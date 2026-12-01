import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../../core/di/injector.dart';
import 'package:proctira_mobile/core/l10n/l10n.dart';
import '../data/attendance_summary_repository.dart';

/// PRC-L006: destination of the `ATTENDANCE_THRESHOLD` push deep link.
///
/// With a student id it shows that student's attendance for the last
/// [AttendanceSummaryRepository.windowDays] days from the attendance
/// percentage API. Without one (an older payload) it says so and links to the
/// attendance screen, instead of the former "live data will populate"
/// placeholder.
class AttendanceSummaryScreen extends StatefulWidget {
  const AttendanceSummaryScreen({super.key, this.studentId, this.repository});

  final String? studentId;

  /// Injected in tests; defaults to the shared gateway client.
  final AttendanceSummaryRepository? repository;

  @override
  State<AttendanceSummaryScreen> createState() =>
      _AttendanceSummaryScreenState();
}

class _AttendanceSummaryScreenState extends State<AttendanceSummaryScreen> {
  Future<AttendanceSummary>? _future;

  @override
  void initState() {
    super.initState();
    _load();
  }

  void _load() {
    final String? id = widget.studentId;
    if (id == null || id.isEmpty) {
      return;
    }
    final AttendanceSummaryRepository repository =
        widget.repository ?? AttendanceSummaryRepository(dio: getIt<Dio>());
    setState(() {
      _future = repository.loadForStudent(id);
    });
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(context.l10n.attendanceSummaryTitle)),
      body: _future == null
          ? _NoStudent(onOpenAttendance: () => context.go('/attendance'))
          : FutureBuilder<AttendanceSummary>(
              future: _future,
              builder:
                  (
                    BuildContext context,
                    AsyncSnapshot<AttendanceSummary> snapshot,
                  ) {
                    if (snapshot.connectionState != ConnectionState.done) {
                      return const Center(child: CircularProgressIndicator());
                    }
                    if (snapshot.hasError) {
                      final Object? error = snapshot.error;
                      return _Message(
                        icon: Icons.error_outline,
                        text: error is AttendanceSummaryException
                            ? error.message
                            : 'Attendance summary could not be loaded.',
                        actionLabel: 'Try again',
                        onAction: _load,
                      );
                    }
                    return _SummaryView(summary: snapshot.requireData);
                  },
            ),
    );
  }
}

class _SummaryView extends StatelessWidget {
  const _SummaryView({required this.summary});

  final AttendanceSummary summary;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final String percent = summary.attendancePercentage.toStringAsFixed(2);
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
      children: <Widget>[
        if (summary.studentName != null)
          Text(summary.studentName!, style: theme.textTheme.titleLarge),
        Text(
          '${summary.startDate} to ${summary.endDate}',
          style: theme.textTheme.bodySmall,
        ),
        const SizedBox(height: 16),
        if (summary.totalRecords == 0)
          Text(context.l10n.attendanceSummaryNoRecords)
        else ...<Widget>[
          Text(
            'Attendance: $percent%',
            key: const Key('attendance-summary-percentage'),
            style: theme.textTheme.headlineSmall,
          ),
          const SizedBox(height: 12),
          _CountRow(label: 'Present', value: summary.presentCount),
          _CountRow(label: 'Late', value: summary.lateCount),
          _CountRow(label: 'Absent', value: summary.absentCount),
          _CountRow(label: 'Excused', value: summary.excusedCount),
          _CountRow(label: 'Days recorded', value: summary.totalRecords),
        ],
      ],
    );
  }
}

class _CountRow extends StatelessWidget {
  const _CountRow({required this.label, required this.value});

  final String label;
  final int value;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: <Widget>[Text(label), Text(value.toString())],
      ),
    );
  }
}

class _NoStudent extends StatelessWidget {
  const _NoStudent({required this.onOpenAttendance});

  final VoidCallback onOpenAttendance;

  @override
  Widget build(BuildContext context) {
    return _Message(
      icon: Icons.info_outline,
      text:
          'This alert did not name a student. Open Attendance to review '
          'your classes.',
      actionLabel: 'Open attendance',
      onAction: onOpenAttendance,
    );
  }
}

class _Message extends StatelessWidget {
  const _Message({
    required this.icon,
    required this.text,
    required this.actionLabel,
    required this.onAction,
  });

  final IconData icon;
  final String text;
  final String actionLabel;
  final VoidCallback onAction;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(icon, size: 48),
            const SizedBox(height: 12),
            Text(text, textAlign: TextAlign.center),
            const SizedBox(height: 12),
            OutlinedButton(onPressed: onAction, child: Text(actionLabel)),
          ],
        ),
      ),
    );
  }
}
