import 'package:dio/dio.dart';

/// PRC-L006: one student's attendance over a recent window, read from the
/// gateway's attendance percentage API (`GET /attendance/percentage`,
/// student scope). The student's class comes from the student record
/// (`GET /students/:id`, `classId` per PRC-M031) because the percentage API
/// needs it for student scope.
class AttendanceSummary {
  const AttendanceSummary({
    required this.studentId,
    required this.studentName,
    required this.startDate,
    required this.endDate,
    required this.totalRecords,
    required this.presentCount,
    required this.absentCount,
    required this.lateCount,
    required this.excusedCount,
    required this.attendancePercentage,
  });

  final String studentId;
  final String? studentName;

  /// Inclusive `YYYY-MM-DD` window.
  final String startDate;
  final String endDate;
  final int totalRecords;
  final int presentCount;
  final int absentCount;
  final int lateCount;
  final int excusedCount;
  final double attendancePercentage;
}

class AttendanceSummaryException implements Exception {
  const AttendanceSummaryException(this.message, {this.statusCode});

  final String message;
  final int? statusCode;

  @override
  String toString() => message;
}

class AttendanceSummaryRepository {
  AttendanceSummaryRepository({required Dio dio, DateTime Function()? clock})
    : _dio = dio,
      _clock = clock ?? DateTime.now;

  final Dio _dio;
  final DateTime Function() _clock;

  /// Days covered by the summary, ending today.
  static const int windowDays = 30;

  Future<AttendanceSummary> loadForStudent(String studentId) async {
    final String id = studentId.trim();
    if (id.isEmpty) {
      throw const AttendanceSummaryException('Student is missing an id');
    }
    final Map<String, dynamic> student = await _getObject(
      '/api/v1/students/${Uri.encodeComponent(id)}',
    );
    final String? classId = _string(student['classId']);
    if (classId == null) {
      throw const AttendanceSummaryException(
        'This student has no current class placement, so there is no '
        'attendance summary to show.',
      );
    }
    final DateTime today = _clock();
    final DateTime end = DateTime(today.year, today.month, today.day);
    final DateTime start = end.subtract(const Duration(days: windowDays - 1));
    final String startDate = _date(start);
    final String endDate = _date(end);
    final Map<String, dynamic> body = await _getObject(
      '/api/v1/attendance/percentage',
      queryParameters: <String, dynamic>{
        'scope': 'student',
        'studentId': id,
        'classId': classId,
        'startDate': startDate,
        'endDate': endDate,
      },
    );
    return AttendanceSummary(
      studentId: id,
      studentName: _name(student),
      startDate: startDate,
      endDate: endDate,
      totalRecords: _int(body['totalRecords']),
      presentCount: _int(body['presentCount']),
      absentCount: _int(body['absentCount']),
      lateCount: _int(body['lateCount']),
      excusedCount: _int(body['excusedCount']),
      attendancePercentage: _double(body['attendancePercentage']),
    );
  }

  Future<Map<String, dynamic>> _getObject(
    String path, {
    Map<String, dynamic>? queryParameters,
  }) async {
    try {
      final Response<dynamic> response = await _dio.get<dynamic>(
        path,
        queryParameters: queryParameters,
      );
      final Object? body = response.data;
      if (body is! Map) {
        throw const AttendanceSummaryException(
          'Unexpected attendance response',
        );
      }
      final Object? data = body['data'];
      return Map<String, dynamic>.from(data is Map ? data : body);
    } on DioException catch (error) {
      throw AttendanceSummaryException(
        error.response?.statusCode == 403
            ? 'You do not have access to this student\'s attendance.'
            : 'Attendance summary could not be loaded.',
        statusCode: error.response?.statusCode,
      );
    }
  }

  static String _date(DateTime value) =>
      '${value.year.toString().padLeft(4, '0')}-'
      '${value.month.toString().padLeft(2, '0')}-'
      '${value.day.toString().padLeft(2, '0')}';

  static String? _string(Object? value) {
    if (value is! String) {
      return null;
    }
    final String trimmed = value.trim();
    return trimmed.isEmpty ? null : trimmed;
  }

  static String? _name(Map<String, dynamic> student) {
    final String first = _string(student['firstName']) ?? '';
    final String last = _string(student['lastName']) ?? '';
    final String joined = '$first $last'.trim();
    return joined.isEmpty ? null : joined;
  }

  static int _int(Object? value) {
    if (value is num) {
      return value.toInt();
    }
    throw const AttendanceSummaryException('Unexpected attendance response');
  }

  static double _double(Object? value) {
    if (value is num) {
      return value.toDouble();
    }
    throw const AttendanceSummaryException('Unexpected attendance response');
  }
}
