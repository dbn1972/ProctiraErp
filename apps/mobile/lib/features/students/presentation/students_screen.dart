import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:proctira_api_client/proctira_api_client.dart';

import '../../../core/di/injector.dart';
import '../../../core/storage/cache_crypto.dart';
import '../../../core/storage/database.dart';
import '../../../core/student/student_cache_sync.dart';
import '../../../core/sync/sync_engine.dart';
import '../../../core/tenant/tenant_provider.dart';
import '../data/student_repository.dart';
import '../../../core/errors/user_error_message.dart';
import 'package:proctira_mobile/core/l10n/l10n.dart';

/// Searchable list of students backed by [StudentRepository] (cache-first).
class StudentsScreen extends StatefulWidget {
  const StudentsScreen({super.key});

  @override
  State<StudentsScreen> createState() => _StudentsScreenState();
}

class _StudentsScreenState extends State<StudentsScreen> {
  final TextEditingController _searchCtrl = TextEditingController();
  late final StudentRepository _repository = StudentRepository(
    database: getIt<AppDatabase>(),
    tenantProvider: getIt<TenantProvider>(),
    syncEngine: getIt<SyncEngine>(),
    cacheCrypto: getIt<CacheCrypto>(),
    studentApi: getIt<StudentApi>(),
  );

  late Future<List<CachedStudent>> _future;

  @override
  void initState() {
    super.initState();
    _future = _repository.searchStudents();
  }

  /// True when the last explicit refresh could not reach the server and the
  /// list shows saved data (PRC-M042 / PRC-M043).
  bool _showingSaved = false;

  void _runSearch() {
    setState(() {
      _future = _repository.searchStudents(query: _searchCtrl.text);
    });
  }

  /// Explicit refresh: pull the full roster from the server, then search.
  void _refresh() {
    setState(() {
      _future = _refreshAndSearch();
    });
  }

  Future<List<CachedStudent>> _refreshAndSearch() async {
    try {
      await _repository.refreshFromServer();
      _showingSaved = false;
    } on ApiException catch (error) {
      if (!isConnectivityFailure(error)) rethrow;
      _showingSaved = true;
    }
    return _repository.searchStudents(
      query: _searchCtrl.text,
      seedFromApi: false,
    );
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(context.l10n.students)),
      body: SafeArea(
        child: Column(
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
              child: TextField(
                controller: _searchCtrl,
                onSubmitted: (_) => _runSearch(),
                textInputAction: TextInputAction.search,
                decoration: InputDecoration(
                  hintText: 'Search by name or ID',
                  prefixIcon: const Icon(Icons.search),
                  suffixIcon: IconButton(
                    icon: const Icon(Icons.refresh),
                    tooltip: 'Refresh from server',
                    onPressed: _refresh,
                  ),
                ),
              ),
            ),
            Expanded(
              child: FutureBuilder<List<CachedStudent>>(
                future: _future,
                builder:
                    (
                      BuildContext context,
                      AsyncSnapshot<List<CachedStudent>> snapshot,
                    ) {
                      if (snapshot.connectionState != ConnectionState.done) {
                        return const Center(child: CircularProgressIndicator());
                      }
                      if (snapshot.hasError) {
                        return _StateMessage(
                          icon: Icons.error_outline,
                          title: 'Something went wrong',
                          message: userErrorMessage(snapshot.error!),
                        );
                      }
                      final List<CachedStudent> students =
                          snapshot.data ?? const <CachedStudent>[];
                      final Widget? savedBanner = _showingSaved
                          ? Semantics(
                              liveRegion: true,
                              child: const ListTile(
                                leading: Icon(Icons.cloud_off_outlined),
                                title: Text(
                                  "You're offline. Showing saved students.",
                                ),
                              ),
                            )
                          : null;
                      if (students.isEmpty && savedBanner != null) {
                        return Column(
                          children: <Widget>[
                            savedBanner,
                            const Expanded(
                              child: _StateMessage(
                                icon: Icons.groups_outlined,
                                title: 'No saved students',
                                message:
                                    'Connect to the network and tap refresh.',
                              ),
                            ),
                          ],
                        );
                      }
                      if (students.isEmpty) {
                        return const _StateMessage(
                          icon: Icons.groups_outlined,
                          title: 'No students yet',
                          message:
                              'Connect to the network to populate the cache, '
                              'then pull the latest roster.',
                        );
                      }
                      final Widget list = ListView.separated(
                        padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
                        itemBuilder: (BuildContext context, int index) {
                          final CachedStudent s = students[index];
                          return _StudentCard(
                            student: s,
                            onTap: () => context.push('/students/${s.id}'),
                          );
                        },
                        separatorBuilder: (_, _) => const SizedBox(height: 10),
                        itemCount: students.length,
                      );
                      if (savedBanner == null) return list;
                      return Column(
                        children: <Widget>[
                          savedBanner,
                          Expanded(child: list),
                        ],
                      );
                    },
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// A single student row rendered as a bordered card with avatar, name and a
/// muted subtitle (national id / institution), plus a trailing chevron.
class _StudentCard extends StatelessWidget {
  const _StudentCard({required this.student, required this.onTap});

  final CachedStudent student;
  final VoidCallback onTap;

  String get _subtitle {
    if (student.nationalId != null && student.nationalId!.isNotEmpty) {
      final String? inst = student.institutionId;
      return (inst == null || inst.isEmpty)
          ? student.nationalId!
          : '${student.nationalId} · $inst';
    }
    final String? inst = student.institutionId;
    return (inst == null || inst.isEmpty) ? 'No ID on record' : inst;
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme cs = theme.colorScheme;
    return Card(
      margin: EdgeInsets.zero,
      child: InkWell(
        borderRadius: BorderRadius.circular(18),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          child: Row(
            children: <Widget>[
              CircleAvatar(
                radius: 22,
                backgroundColor: cs.primaryContainer,
                child: Text(
                  student.fullName.isEmpty
                      ? '?'
                      : student.fullName[0].toUpperCase(),
                  style: theme.textTheme.titleMedium?.copyWith(
                    color: cs.onPrimaryContainer,
                    fontWeight: FontWeight.w800,
                  ),
                ),
              ),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      student.fullName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.titleMedium?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      _subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: cs.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Icon(Icons.chevron_right, color: cs.onSurfaceVariant),
            ],
          ),
        ),
      ),
    );
  }
}

/// Centered icon + title + message used for loading-error and empty states.
class _StateMessage extends StatelessWidget {
  const _StateMessage({
    required this.icon,
    required this.title,
    required this.message,
  });

  final IconData icon;
  final String title;
  final String message;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme cs = theme.colorScheme;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(icon, size: 48, color: cs.onSurfaceVariant),
            const SizedBox(height: 16),
            Text(
              title,
              textAlign: TextAlign.center,
              style: theme.textTheme.titleMedium,
            ),
            const SizedBox(height: 6),
            Text(
              message,
              textAlign: TextAlign.center,
              style: theme.textTheme.bodyMedium?.copyWith(
                color: cs.onSurfaceVariant,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
