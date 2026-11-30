import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:proctira_mobile/features/attendance/data/attendance_summary_repository.dart';
import 'package:proctira_mobile/features/attendance/presentation/attendance_summary_screen.dart';

/// PRC-L006: the attendance-threshold deep link opens a real summary read
/// from the attendance percentage API, not a placeholder.
class _Reply {
  const _Reply(this.body, {this.status = 200});
  final String body;
  final int status;
}

class _ScriptedAdapter implements HttpClientAdapter {
  _ScriptedAdapter(this.routes);
  final Map<String, _Reply> routes;
  final List<RequestOptions> calls = <RequestOptions>[];

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    calls.add(options);
    final _Reply? reply = routes[options.path];
    return ResponseBody.fromString(
      reply?.body ?? '{"message":"not found"}',
      reply?.status ?? 404,
      headers: <String, List<String>>{
        Headers.contentTypeHeader: <String>['application/json'],
      },
    );
  }

  @override
  void close({bool force = false}) {}
}

AttendanceSummaryRepository _repo(_ScriptedAdapter adapter) {
  final Dio dio = Dio(BaseOptions(baseUrl: 'http://localhost'));
  dio.httpClientAdapter = adapter;
  return AttendanceSummaryRepository(
    dio: dio,
    clock: () => DateTime(2026, 3, 30, 15),
  );
}

const String _student =
    '{"data":{"id":"stu-1","firstName":"Asha","lastName":"Rao","classId":"cls-9"}}';
const String _percentage =
    '{"scope":"student","totalRecords":20,"presentCount":15,"absentCount":4,'
    '"excusedCount":0,"lateCount":1,"earlyDepartureCount":0,'
    '"attendancePercentage":80,"absencePercentage":20}';

void main() {
  test('reads the student class, then the student-scope percentage', () async {
    final _ScriptedAdapter adapter = _ScriptedAdapter(<String, _Reply>{
      '/api/v1/students/stu-1': const _Reply(_student),
      '/api/v1/attendance/percentage': const _Reply(_percentage),
    });
    final AttendanceSummary summary = await _repo(
      adapter,
    ).loadForStudent('stu-1');
    expect(summary.studentName, 'Asha Rao');
    expect(summary.attendancePercentage, 80);
    expect(summary.absentCount, 4);
    expect(summary.startDate, '2026-03-01');
    expect(summary.endDate, '2026-03-30');
    final RequestOptions percentage = adapter.calls.last;
    expect(percentage.path, '/api/v1/attendance/percentage');
    expect(percentage.queryParameters, <String, dynamic>{
      'scope': 'student',
      'studentId': 'stu-1',
      'classId': 'cls-9',
      'startDate': '2026-03-01',
      'endDate': '2026-03-30',
    });
  });

  test('a student without a class placement is reported, not faked', () async {
    final _ScriptedAdapter adapter = _ScriptedAdapter(<String, _Reply>{
      '/api/v1/students/stu-1': const _Reply(
        '{"data":{"id":"stu-1","firstName":"Asha","classId":null}}',
      ),
    });
    expect(
      () => _repo(adapter).loadForStudent('stu-1'),
      throwsA(isA<AttendanceSummaryException>()),
    );
  });

  testWidgets('screen shows the live percentage for the linked student', (
    WidgetTester tester,
  ) async {
    final _ScriptedAdapter adapter = _ScriptedAdapter(<String, _Reply>{
      '/api/v1/students/stu-1': const _Reply(_student),
      '/api/v1/attendance/percentage': const _Reply(_percentage),
    });
    await tester.pumpWidget(
      MaterialApp(
        home: AttendanceSummaryScreen(
          studentId: 'stu-1',
          repository: _repo(adapter),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('Attendance: 80.00%'), findsOneWidget);
    expect(find.text('Asha Rao'), findsOneWidget);
    expect(find.textContaining('Live data will populate'), findsNothing);
  });

  testWidgets('screen explains a payload without a student', (
    WidgetTester tester,
  ) async {
    await tester.pumpWidget(const MaterialApp(home: AttendanceSummaryScreen()));
    expect(find.textContaining('did not name a student'), findsOneWidget);
    expect(find.text('Open attendance'), findsOneWidget);
  });

  testWidgets('screen shows a load failure with retry', (
    WidgetTester tester,
  ) async {
    final _ScriptedAdapter adapter = _ScriptedAdapter(<String, _Reply>{
      '/api/v1/students/stu-1': const _Reply('{"message":"no"}', status: 403),
    });
    await tester.pumpWidget(
      MaterialApp(
        home: AttendanceSummaryScreen(
          studentId: 'stu-1',
          repository: _repo(adapter),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(
      find.text('You do not have access to this student\'s attendance.'),
      findsOneWidget,
    );
    expect(find.text('Try again'), findsOneWidget);
  });
}
