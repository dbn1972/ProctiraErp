import 'dart:async';

import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import 'package:proctira_api_client/proctira_api_client.dart';

import '../../../core/di/injector.dart';
import '../../../core/errors/user_error_message.dart';
import '../../../core/storage/cache_crypto.dart';
import '../../../core/storage/database.dart';
import '../../../core/sync/conflict_resolver.dart';
import '../../../core/sync/sync_engine.dart';
import '../../../core/sync/sync_status_banner.dart';
import '../../../core/tenant/tenant_provider.dart';
import '../../institutions/data/institution_repository.dart';
import '../data/attendance_repository.dart';
import 'attendance_academic_period_picker.dart';
import 'attendance_class_picker.dart';
import 'attendance_geofence_widget.dart';
import 'package:proctira_mobile/core/l10n/l10n.dart';

/// Offline-first attendance marking screen.
///
/// Workflow:
/// 1. The user picks a cached institution, optional class, and date.
/// 2. The screen loads the roster from `students_cache` (or the API when the
///    cache is empty), merges in any existing offline marks for that date,
///    and displays a geofence banner.
/// 3. Each tap of a status chip queues a sync op via [SyncEngine] and updates
///    the local cache immediately so the row appears as recorded even when
///    the device is offline.
class AttendanceScreen extends StatefulWidget {
  const AttendanceScreen({super.key});

  @override
  State<AttendanceScreen> createState() => _AttendanceScreenState();
}

class _AttendanceScreenState extends State<AttendanceScreen> {
  final TextEditingController _institutionCtrl = TextEditingController();

  /// Academic period the marks belong to; the backend requires it on every
  /// attendance record (PRC-H060). Chosen from the institution's real periods
  /// (fed by GET /api/v1/academic-periods) rather than a typed UUID.
  List<AcademicPeriodOption> _periods = const <AcademicPeriodOption>[];
  String? _selectedPeriodId;
  bool _periodsLoading = false;
  String? _periodsError;
  DateTime _date = DateTime.now();
  bool _loading = false;
  bool _submitting = false;
  String? _loadError;

  /// Non-blocking notice when cached rows are shown because the refresh
  /// failed (PRC-M032).
  String? _staleNotice;

  /// Class picker (PRC-M031): only classes present in the roster cache.
  List<String> _knownClasses = const <String>[];
  String? _selectedClass;
  List<AttendanceRosterEntry> _roster = const <AttendanceRosterEntry>[];

  late final AttendanceRepository _repository = AttendanceRepository(
    database: getIt<AppDatabase>(),
    tenantProvider: getIt<TenantProvider>(),
    syncEngine: getIt<SyncEngine>(),
    cacheCrypto: getIt<CacheCrypto>(),
    studentApi: getIt<StudentApi>(),
  );
  late final GeofenceLocator _locator = buildAppGeofenceLocator();
  late final InstitutionApi _institutionApi = getIt<InstitutionApi>();
  late final InstitutionRepository _institutionRepository =
      getIt<InstitutionRepository>();

  /// Cached institutions (PRC-L011): drives the institution picker. Empty
  /// only when this device has never cached any institution (e.g. a teacher
  /// who has not opened Institutions yet); the screen then offers a refresh
  /// instead of a free-text institution id field.
  List<CachedInstitution> _institutions = const <CachedInstitution>[];
  bool _institutionsRefreshing = false;
  String? _institutionsError;
  late final SyncStatusController _syncStatus = EngineSyncStatusController(
    engine: getIt<SyncEngine>(),
    resolver: ConflictResolver(database: getIt<AppDatabase>()),
  );
  StreamSubscription<void>? _queueSub;
  bool _reloadQueued = false;

  @override
  void initState() {
    super.initState();
    // Keep per-row sync state (synced / failed / conflict) current as the
    // queue drains in the background (PRC-H011).
    _queueSub = _syncStatus.changes.listen((_) => _reloadQuietly());
    // PRC-H060: load the institution's academic periods so the teacher picks a
    // real period instead of typing a UUID.
    unawaited(_loadPeriods());
    // PRC-L011: load the cached institutions list for the picker.
    unawaited(_loadInstitutions());
  }

  Future<void> _loadInstitutions() async {
    final List<CachedInstitution> institutions = await _institutionRepository
        .list();
    if (!mounted) return;
    setState(() => _institutions = institutions);
  }

  /// PRC-L011: fetch institutions into the cache (needs the network), then
  /// reload the picker from the cache even if the fetch failed.
  Future<void> _refreshInstitutions() async {
    setState(() {
      _institutionsRefreshing = true;
      _institutionsError = null;
    });
    String? error;
    try {
      await _institutionRepository.refreshAll();
    } catch (e) {
      error = userErrorMessage(e, context: 'institutions');
    }
    await _loadInstitutions();
    if (!mounted) return;
    setState(() {
      _institutionsRefreshing = false;
      _institutionsError = _institutions.isEmpty ? error : null;
    });
  }

  void _onInstitutionSelected(String? institutionId) {
    if (institutionId == null) return;
    setState(() => _institutionCtrl.text = institutionId);
    unawaited(_loadPeriods());
    unawaited(_loadRoster());
  }

  /// Load academic periods for the picker (PRC-H060). Periods are tenant-scoped
  /// on the backend; failures surface as a helper/error and leave marking gated
  /// (no selectable period ⇒ cannot mark).
  Future<void> _loadPeriods() async {
    setState(() {
      _periodsLoading = true;
      _periodsError = null;
    });
    try {
      final List<Map<String, dynamic>> rows = await _institutionApi
          .fetchAcademicPeriods(
            _institutionCtrl.text.trim().isEmpty
                ? null
                : _institutionCtrl.text.trim(),
          );
      final List<AcademicPeriodOption> options = rows
          .map(AcademicPeriodOption.fromJson)
          .whereType<AcademicPeriodOption>()
          .toList(growable: false);
      if (!mounted) return;
      setState(() {
        _periods = options;
        if (_selectedPeriodId != null &&
            !options.any(
              (AcademicPeriodOption p) => p.id == _selectedPeriodId,
            )) {
          _selectedPeriodId = null;
        }
        _periodsLoading = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _periodsLoading = false;
        _periodsError = userErrorMessage(error, context: 'academic periods');
      });
    }
  }

  Future<void> _reloadQuietly() async {
    if (_roster.isEmpty || _loading || _reloadQueued) return;
    _reloadQueued = true;
    await Future<void>.delayed(const Duration(milliseconds: 300));
    _reloadQueued = false;
    if (!mounted || _roster.isEmpty) return;
    try {
      final List<AttendanceRosterEntry> roster = await _repository.loadRoster(
        institutionId: _institutionCtrl.text.trim(),
        classId: _selectedClass,
        date: _dateString,
        // Queue-status refreshes only re-read the cache.
        refresh: false,
      );
      if (mounted) setState(() => _roster = roster);
    } catch (_) {
      // Keep the current roster; an explicit reload surfaces errors.
    }
  }

  String get _dateString => DateFormat('yyyy-MM-dd').format(_date);

  @override
  void dispose() {
    _queueSub?.cancel();
    _institutionCtrl.dispose();
    super.dispose();
  }

  Future<void> _pickDate() async {
    final DateTime now = DateTime.now();
    final DateTime? picked = await showDatePicker(
      context: context,
      initialDate: _date,
      firstDate: DateTime(now.year - 5),
      // Requirement 9.1 / 9.7: future attendance is rejected by the server,
      // surface the same constraint in the UI.
      lastDate: now,
    );
    if (picked != null) {
      setState(() => _date = picked);
    }
  }

  Future<void> _loadRoster() async {
    final String institution = _institutionCtrl.text.trim();
    if (institution.isEmpty) {
      setState(() {
        _loadError = 'Choose an institution to load the roster.';
        _roster = const <AttendanceRosterEntry>[];
      });
      return;
    }
    setState(() {
      _loading = true;
      _loadError = null;
      _staleNotice = null;
    });
    try {
      final RosterLoadResult result = await _repository.loadRosterWithStatus(
        institutionId: institution,
        classId: _selectedClass,
        date: _dateString,
      );
      if (!mounted) return;
      final Object? refreshError = result.refreshError;
      setState(() {
        _roster = result.entries;
        _knownClasses = result.knownClasses;
        if (_selectedClass != null && !_knownClasses.contains(_selectedClass)) {
          _selectedClass = null;
        }
        _loading = false;
        if (refreshError != null) {
          final String reason = userErrorMessage(
            refreshError,
            context: 'attendance roster refresh',
          );
          if (result.entries.isEmpty) {
            _loadError = 'Unable to load roster. $reason';
          } else {
            _staleNotice = 'Showing saved roster. $reason';
          }
        }
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _loadError =
            'Unable to load roster. '
            '${userErrorMessage(error, context: 'attendance roster')}';
        _loading = false;
      });
    }
  }

  /// Push queued marks now and report the outcome (PRC-M038). Marks are
  /// queued per tap; this is the explicit "send them" step.
  Future<void> _submit() async {
    setState(() => _submitting = true);
    String message;
    try {
      final AttendanceSubmitSummary summary = await _repository.submitPending();
      message = summary.describe();
      final List<AttendanceRosterEntry> roster = await _repository.loadRoster(
        institutionId: _institutionCtrl.text.trim(),
        classId: _selectedClass,
        date: _dateString,
        refresh: false,
      );
      if (mounted) setState(() => _roster = roster);
    } catch (error) {
      message =
          'Could not submit attendance. '
          '${userErrorMessage(error, context: 'attendance submit')}';
    }
    if (!mounted) return;
    setState(() => _submitting = false);
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  /// Marks are only queued once every backend-required field is known, so
  /// nothing reaches the sync queue that the server would reject (PRC-H060).
  bool get _canMark =>
      (_selectedClass?.trim().isNotEmpty ?? false) &&
      (_selectedPeriodId?.trim().isNotEmpty ?? false);

  Future<void> _mark(
    AttendanceRosterEntry entry,
    AttendanceStatus status, {
    String? comment,
  }) async {
    if (!_canMark) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(context.l10n.attendanceSelectClassFirst)),
      );
      return;
    }
    try {
      final AttendanceRosterEntry saved = await _repository.markAttendance(
        entry: entry,
        institutionId: _institutionCtrl.text.trim(),
        classId: _selectedClass,
        academicPeriodId: _selectedPeriodId,
        date: _dateString,
        status: status,
        comment: comment,
      );
      if (!mounted) return;
      setState(() {
        _roster = _roster
            .map((AttendanceRosterEntry e) {
              if (e.studentId == saved.studentId) {
                return AttendanceRosterEntry(
                  studentId: e.studentId,
                  studentName: e.studentName,
                  recordId: saved.recordId,
                  status: saved.status,
                  comment: saved.comment,
                  version: saved.version,
                  synced: false,
                  queueStatus: saved.queueStatus,
                );
              }
              return e;
            })
            .toList(growable: false);
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          duration: const Duration(seconds: 2),
          content: Text(
            context.l10n.attendanceMarked(entry.studentName, status.toWire()),
          ),
        ),
      );
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            'Failed to save. '
            '${userErrorMessage(error, context: 'attendance mark')}',
          ),
        ),
      );
    }
  }

  Future<String?> _promptComment(AttendanceRosterEntry entry) async {
    final TextEditingController ctrl = TextEditingController(
      text: entry.comment ?? '',
    );
    final String? value = await showDialog<String>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: Text(context.l10n.attendanceCommentFor(entry.studentName)),
        content: TextField(
          controller: ctrl,
          maxLines: 3,
          decoration: const InputDecoration(hintText: 'Optional comment'),
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: Text(context.l10n.cancel),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, ctrl.text.trim()),
            child: Text(context.l10n.save),
          ),
        ],
      ),
    );
    ctrl.dispose();
    return value;
  }

  // v2.0 status palette.
  static const Color _presentColor = Color(0xFF10B981);
  static const Color _absentColor = Color(0xFFEF4444);
  static const Color _lateColor = Color(0xFFF59E0B);

  Future<void> _markAllPresent() async {
    for (final AttendanceRosterEntry entry in _roster) {
      if (entry.status != AttendanceStatus.present) {
        await _mark(entry, AttendanceStatus.present);
      }
    }
  }

  /// PRC-L011: confirm before bulk-marking the whole roster present, so an
  /// accidental tap cannot silently overwrite every unmarked row.
  Future<void> _confirmMarkAllPresent() async {
    final int count = _roster
        .where(
          (AttendanceRosterEntry e) => e.status != AttendanceStatus.present,
        )
        .length;
    if (count == 0) return;
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: Text(context.l10n.attendanceMarkAllPresentTitle),
        content: Text(
          'Mark all $count student${count == 1 ? '' : 's'} present?',
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(context.l10n.cancel),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(context.l10n.confirm),
          ),
        ],
      ),
    );
    if (confirmed == true) {
      await _markAllPresent();
    }
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme cs = theme.colorScheme;

    final int present = _roster
        .where(
          (AttendanceRosterEntry e) => e.status == AttendanceStatus.present,
        )
        .length;
    final int absent = _roster
        .where((AttendanceRosterEntry e) => e.status == AttendanceStatus.absent)
        .length;
    final int late = _roster
        .where((AttendanceRosterEntry e) => e.status == AttendanceStatus.late)
        .length;
    final int marked = _roster
        .where((AttendanceRosterEntry e) => e.status != null)
        .length;
    final int total = _roster.length;
    final int left = total - present - absent - late;

    return Scaffold(
      appBar: AppBar(title: Text(context.l10n.attendance)),
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              // PRC-L011: pick a cached institution by name; there is no
              // free-text institution id entry. When the cache is empty
              // (nothing synced yet on this device) offer a refresh.
              _institutions.isEmpty
                  ? _NoInstitutionsNotice(
                      key: const ValueKey<String>('no-institutions-notice'),
                      refreshing: _institutionsRefreshing,
                      error: _institutionsError,
                      onRefresh: _refreshInstitutions,
                    )
                  : DropdownButtonFormField<String?>(
                      key: ValueKey<String?>(
                        'institution-${_institutionCtrl.text}-${_institutions.length}',
                      ),
                      initialValue:
                          _institutions.any(
                            (CachedInstitution i) =>
                                i.id == _institutionCtrl.text,
                          )
                          ? _institutionCtrl.text
                          : null,
                      isExpanded: true,
                      decoration: const InputDecoration(
                        labelText: 'Institution',
                        prefixIcon: Icon(Icons.school_outlined),
                      ),
                      items: <DropdownMenuItem<String?>>[
                        for (final CachedInstitution institution
                            in _institutions)
                          DropdownMenuItem<String?>(
                            value: institution.id,
                            child: Text(institution.name),
                          ),
                      ],
                      onChanged: _onInstitutionSelected,
                    ),
              const SizedBox(height: 12),
              AttendanceAcademicPeriodPicker(
                periods: _periods,
                value: _selectedPeriodId,
                loading: _periodsLoading,
                error: _periodsError,
                onChanged: (String? value) =>
                    setState(() => _selectedPeriodId = value),
              ),
              const SizedBox(height: 12),
              Row(
                children: <Widget>[
                  Expanded(
                    child: AttendanceClassPicker(
                      classes: _knownClasses,
                      value: _selectedClass,
                      onChanged: (String? value) {
                        setState(() => _selectedClass = value);
                        if (_roster.isNotEmpty || _knownClasses.isNotEmpty) {
                          unawaited(_loadRoster());
                        }
                      },
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: InputDecorator(
                      decoration: const InputDecoration(
                        labelText: 'Date',
                        prefixIcon: Icon(Icons.calendar_today_outlined),
                      ),
                      child: InkWell(
                        onTap: _pickDate,
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 8),
                          child: Text(_dateString),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              FilledButton.icon(
                onPressed: _loading ? null : _loadRoster,
                icon: const Icon(Icons.refresh),
                label: Text(_loading ? 'Loading…' : 'Load roster'),
              ),
              if (_institutionCtrl.text.trim().isNotEmpty)
                AttendanceGeofenceWidget(
                  institutionId: _institutionCtrl.text.trim(),
                  locator: _locator,
                ),
              const SizedBox(height: 8),
              SyncStatusBanner(controller: _syncStatus),
              if (_staleNotice != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Semantics(
                    liveRegion: true,
                    child: Row(
                      children: <Widget>[
                        const Icon(Icons.cloud_off_outlined, size: 18),
                        const SizedBox(width: 8),
                        Expanded(child: Text(_staleNotice!)),
                        TextButton(
                          onPressed: _loading ? null : _loadRoster,
                          child: Text(context.l10n.retry),
                        ),
                      ],
                    ),
                  ),
                ),
              if (_loadError != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Text(
                    _loadError!,
                    style: theme.textTheme.bodyMedium?.copyWith(
                      color: theme.colorScheme.error,
                    ),
                  ),
                ),
              if (_roster.isNotEmpty) ...<Widget>[
                _SummaryHeader(
                  present: present,
                  absent: absent,
                  late: late,
                  left: left,
                  total: total,
                  onMarkAllPresent: _confirmMarkAllPresent,
                ),
                const SizedBox(height: 12),
              ],
              Expanded(
                child: _roster.isEmpty
                    ? Center(
                        child: Text(
                          _loading
                              ? 'Loading roster…'
                              : 'Roster is empty. Load students from the cache or sync online.',
                          style: theme.textTheme.bodyMedium,
                          textAlign: TextAlign.center,
                        ),
                      )
                    : ListView.separated(
                        itemBuilder: (BuildContext context, int index) =>
                            _RosterRow(
                              entry: _roster[index],
                              onMark: (AttendanceStatus status) =>
                                  _mark(_roster[index], status),
                              onComment: () async {
                                final String? comment = await _promptComment(
                                  _roster[index],
                                );
                                if (comment != null) {
                                  await _mark(
                                    _roster[index],
                                    _roster[index].status ??
                                        AttendanceStatus.present,
                                    comment: comment,
                                  );
                                }
                              },
                            ),
                        separatorBuilder: (_, _) => const SizedBox(height: 8),
                        itemCount: _roster.length,
                      ),
              ),
            ],
          ),
        ),
      ),
      bottomNavigationBar: _roster.isEmpty
          ? null
          : SafeArea(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                child: FilledButton.icon(
                  onPressed: marked == 0 || _submitting ? null : _submit,
                  icon: const Icon(Icons.cloud_upload_outlined, size: 20),
                  label: Text(
                    _submitting
                        ? 'Submitting…'
                        : 'Submit · $marked of $total marked',
                  ),
                  style: FilledButton.styleFrom(
                    backgroundColor: cs.primary,
                    foregroundColor: cs.onPrimary,
                  ),
                ),
              ),
            ),
    );
  }
}

/// Counts header with a tri-colour distribution bar + "All present" action.
class _SummaryHeader extends StatelessWidget {
  const _SummaryHeader({
    required this.present,
    required this.absent,
    required this.late,
    required this.left,
    required this.total,
    required this.onMarkAllPresent,
  });

  final int present;
  final int absent;
  final int late;
  final int left;
  final int total;
  final VoidCallback onMarkAllPresent;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme cs = theme.colorScheme;
    final double denom = total == 0 ? 1 : total.toDouble();
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: <Widget>[
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Wrap(
                    spacing: 14,
                    runSpacing: 4,
                    children: <Widget>[
                      _countLabel(
                        '$present present',
                        _AttendanceScreenState._presentColor,
                      ),
                      _countLabel(
                        '$absent absent',
                        _AttendanceScreenState._absentColor,
                      ),
                      _countLabel(
                        '$late late',
                        _AttendanceScreenState._lateColor,
                      ),
                      _countLabel('$left left', cs.onSurfaceVariant),
                    ],
                  ),
                  const SizedBox(height: 10),
                  ClipRRect(
                    borderRadius: BorderRadius.circular(999),
                    child: SizedBox(
                      height: 8,
                      child: Row(
                        children: <Widget>[
                          Expanded(
                            flex: (present / denom * 1000).round(),
                            child: const ColoredBox(
                              color: _AttendanceScreenState._presentColor,
                            ),
                          ),
                          Expanded(
                            flex: (absent / denom * 1000).round(),
                            child: const ColoredBox(
                              color: _AttendanceScreenState._absentColor,
                            ),
                          ),
                          Expanded(
                            flex: (late / denom * 1000).round(),
                            child: const ColoredBox(
                              color: _AttendanceScreenState._lateColor,
                            ),
                          ),
                          Expanded(
                            flex: (left / denom * 1000).round(),
                            child: ColoredBox(
                              color: cs.surfaceContainerHighest,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 12),
            OutlinedButton(
              onPressed: onMarkAllPresent,
              style: OutlinedButton.styleFrom(
                minimumSize: const Size(0, 40),
                padding: const EdgeInsets.symmetric(horizontal: 14),
                textStyle: theme.textTheme.labelLarge,
              ),
              child: Text(context.l10n.attendanceAllPresent),
            ),
          ],
        ),
      ),
    );
  }

  Widget _countLabel(String text, Color color) {
    return Text(
      text,
      style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: color),
    );
  }
}

class _RosterRow extends StatelessWidget {
  const _RosterRow({
    required this.entry,
    required this.onMark,
    required this.onComment,
  });

  final AttendanceRosterEntry entry;
  final void Function(AttendanceStatus status) onMark;
  final VoidCallback onComment;

  String _initials(String name) {
    final List<String> parts = name
        .trim()
        .split(RegExp(r'\s+'))
        .where((String p) => p.isNotEmpty)
        .toList();
    if (parts.isEmpty) return '?';
    if (parts.length == 1) {
      return parts.first.substring(0, 1).toUpperCase();
    }
    return (parts.first.substring(0, 1) + parts.last.substring(0, 1))
        .toUpperCase();
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme cs = theme.colorScheme;
    final bool hasComment = entry.comment != null && entry.comment!.isNotEmpty;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Row(
          children: <Widget>[
            CircleAvatar(
              radius: 20,
              backgroundColor: cs.primary.withValues(alpha: 0.12),
              child: Text(
                _initials(entry.studentName),
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w800,
                  color: cs.primary,
                ),
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    entry.studentName,
                    style: theme.textTheme.titleMedium,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  const SizedBox(height: 2),
                  Row(
                    children: <Widget>[
                      Flexible(
                        child: SyncRowStateLabel(
                          recorded: entry.status != null,
                          synced: entry.synced,
                          queueStatus: entry.queueStatus,
                        ),
                      ),
                      if (hasComment) ...<Widget>[
                        const SizedBox(width: 6),
                        Icon(
                          Icons.comment_outlined,
                          size: 13,
                          color: cs.onSurfaceVariant,
                        ),
                      ],
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(width: 8),
            _SegmentedAttendance(status: entry.status, onMark: onMark),
            IconButton(
              constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
              icon: const Icon(Icons.comment_outlined, size: 18),
              tooltip: 'Add comment',
              onPressed: onComment,
            ),
          ],
        ),
      ),
    );
  }
}

/// Compact P / A / L segmented control coloured by the v2.0 status palette.
class _SegmentedAttendance extends StatelessWidget {
  const _SegmentedAttendance({required this.status, required this.onMark});

  final AttendanceStatus? status;
  final void Function(AttendanceStatus status) onMark;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme cs = theme.colorScheme;
    return Container(
      decoration: BoxDecoration(
        color: cs.surfaceContainerHighest.withValues(alpha: 0.5),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: theme.dividerColor),
      ),
      padding: const EdgeInsets.all(2),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          _segment(
            'P',
            AttendanceStatus.present,
            _AttendanceScreenState._presentColor,
          ),
          _segment(
            'A',
            AttendanceStatus.absent,
            _AttendanceScreenState._absentColor,
          ),
          _segment(
            'L',
            AttendanceStatus.late,
            _AttendanceScreenState._lateColor,
          ),
        ],
      ),
    );
  }

  Widget _segment(String label, AttendanceStatus value, Color color) {
    final bool selected = status == value;
    // PRC-L011: the tappable area is 48x48 (a11y minimum touch target); the
    // visual glyph stays 30x30, centered inside via padding rather than
    // stretched to fill the larger box.
    return GestureDetector(
      onTap: () => onMark(value),
      child: SizedBox(
        width: 48,
        height: 48,
        child: Center(
          child: AnimatedContainer(
            duration: const Duration(milliseconds: 120),
            width: 30,
            height: 30,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: selected ? color : Colors.transparent,
              borderRadius: BorderRadius.circular(8),
            ),
            child: Text(
              label,
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w800,
                color: selected ? Colors.white : color,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// PRC-L011: shown instead of a free-text institution id field when this
/// device has no cached institutions yet.
class _NoInstitutionsNotice extends StatelessWidget {
  const _NoInstitutionsNotice({
    super.key,
    required this.refreshing,
    required this.error,
    required this.onRefresh,
  });

  final bool refreshing;
  final String? error;
  final Future<void> Function() onRefresh;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    return InputDecorator(
      decoration: InputDecoration(
        labelText: 'Institution',
        prefixIcon: const Icon(Icons.school_outlined),
        errorText: error,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            'No institutions on this device yet. Connect to the network '
            'and refresh to choose one.',
            style: theme.textTheme.bodyMedium,
          ),
          const SizedBox(height: 8),
          OutlinedButton.icon(
            onPressed: refreshing ? null : onRefresh,
            icon: const Icon(Icons.refresh),
            label: Text(refreshing ? 'Refreshing…' : 'Refresh institutions'),
          ),
        ],
      ),
    );
  }
}
