import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:go_router/go_router.dart';

import '../../features/assessment/presentation/assessment_results_screen.dart';
import '../../features/auth/presentation/login_screen.dart';
import '../../features/auth/presentation/lock_screen.dart';
import '../notifications/notification_router.dart';
import '../../features/attendance/presentation/attendance_screen.dart';
import '../../features/attendance/presentation/attendance_summary_screen.dart';
import '../../features/examination/presentation/examination_list_screen.dart';
import '../../features/examination/presentation/examination_results_screen.dart';
import '../../features/health/presentation/health_records_screen.dart';
import '../../features/home/presentation/home_screen.dart';
import '../../features/institutions/presentation/institution_detail_screen.dart';
import '../../features/institutions/presentation/institutions_screen.dart';
import '../../features/notifications/presentation/notification_preferences_screen.dart';
import '../../features/notifications/presentation/notifications_screen.dart';
import '../../features/parent_portal/presentation/parent_consents_screen.dart';
import '../../features/parent_portal/presentation/parent_fees_screen.dart';
import '../../features/parent_portal/presentation/parent_home_screen.dart';
import '../../features/parent_portal/presentation/parent_messages_screen.dart';
import '../../features/profile/presentation/language_screen.dart';
import '../../features/profile/presentation/profile_screen.dart';
import '../../features/profile/presentation/theme_screen.dart';
import '../../features/reports/presentation/report_detail_screen.dart';
import '../../features/reports/presentation/reports_screen.dart';
import '../../features/scholarship/presentation/scholarship_application_screen.dart';
import '../../features/scholarship/presentation/scholarship_programs_screen.dart';
import '../../features/scholarship/presentation/scholarship_status_screen.dart';
import '../../features/students/presentation/document_capture_screen.dart';
import '../../features/students/presentation/enrollment_history_screen.dart';
import '../../features/students/presentation/student_profile_screen.dart';
import '../../features/students/presentation/students_screen.dart';
import '../../features/tenant/presentation/tenant_selection_screen.dart';
import '../auth/auth_bloc.dart';
import '../di/injector.dart';
import '../student/selected_student_store.dart';
import '../auth/session_roles.dart';
import '../tenant/tenant_provider.dart';

/// GoRouter configuration with auth + tenant guards.
///
/// Redirect rules:
/// - If no tenant is configured, send the user to `/tenant`.
/// - If unauthenticated, send the user to `/login`.
/// - Authenticated users hitting `/login` or `/tenant` are bounced to `/`.
class AppRouter {
  AppRouter(this._authBloc) {
    _config = GoRouter(
      initialLocation: '/',
      refreshListenable: _AuthListenable(_authBloc),
      redirect: _redirect,
      routes: <RouteBase>[
        GoRoute(
          path: '/',
          name: 'home',
          builder: (BuildContext context, GoRouterState state) =>
              const HomeScreen(),
        ),
        // Parent portal mode — separate from staff-leaning HomeScreen.
        GoRoute(
          path: '/parent',
          name: 'parent-home',
          builder: (BuildContext context, GoRouterState state) =>
              const ParentHomeScreen(),
          routes: <RouteBase>[
            GoRoute(
              path: 'messages',
              name: 'parent-messages',
              builder: (BuildContext context, GoRouterState state) =>
                  ParentMessagesScreen(studentId: _parentStudentId(state)),
            ),
            GoRoute(
              path: 'consents',
              name: 'parent-consents',
              builder: (BuildContext context, GoRouterState state) =>
                  ParentConsentsScreen(studentId: _parentStudentId(state)),
            ),
            GoRoute(
              path: 'fees',
              name: 'parent-fees',
              builder: (BuildContext context, GoRouterState state) =>
                  ParentFeesScreen(studentId: _parentStudentId(state)),
            ),
          ],
        ),
        GoRoute(
          path: '/login',
          name: 'login',
          builder: (BuildContext context, GoRouterState state) =>
              const LoginScreen(),
        ),
        GoRoute(
          path: '/lock',
          name: 'lock',
          builder: (BuildContext context, GoRouterState state) =>
              const LockScreen(),
        ),
        GoRoute(
          path: '/tenant',
          name: 'tenant',
          builder: (BuildContext context, GoRouterState state) =>
              const TenantSelectionScreen(),
        ),
        GoRoute(
          path: '/attendance',
          name: 'attendance',
          builder: (BuildContext context, GoRouterState state) =>
              const AttendanceScreen(),
          routes: <RouteBase>[
            // PRC-L006: attendance-threshold pushes deep-link here with the
            // student (`?studentId=`); the screen reads the attendance
            // percentage API instead of the old reports placeholder.
            GoRoute(
              path: 'reports',
              name: 'attendance-reports',
              builder: (BuildContext context, GoRouterState state) =>
                  AttendanceSummaryScreen(
                    studentId: NotificationRouter.safeStudentId(
                      state.uri.queryParameters['studentId'],
                    ),
                  ),
            ),
          ],
        ),
        GoRoute(
          path: '/students',
          name: 'students',
          builder: (BuildContext context, GoRouterState state) =>
              const StudentsScreen(),
          routes: <RouteBase>[
            GoRoute(
              path: ':id',
              name: 'student-profile',
              builder: (BuildContext context, GoRouterState state) =>
                  StudentProfileScreen(
                    studentId: state.pathParameters['id'] ?? '',
                  ),
              routes: <RouteBase>[
                GoRoute(
                  path: 'enrollments',
                  name: 'student-enrollments',
                  builder: (BuildContext context, GoRouterState state) =>
                      EnrollmentHistoryScreen(
                        studentId: state.pathParameters['id'] ?? '',
                      ),
                ),
                GoRoute(
                  path: 'documents/capture',
                  name: 'student-document-capture',
                  builder: (BuildContext context, GoRouterState state) =>
                      DocumentCaptureScreen(
                        studentId: state.pathParameters['id'] ?? '',
                      ),
                ),
              ],
            ),
          ],
        ),
        GoRoute(
          path: '/institutions',
          name: 'institutions',
          builder: (BuildContext context, GoRouterState state) =>
              const InstitutionsScreen(),
          routes: <RouteBase>[
            GoRoute(
              path: ':id',
              name: 'institution-detail',
              builder: (BuildContext context, GoRouterState state) =>
                  InstitutionDetailScreen(id: state.pathParameters['id'] ?? ''),
            ),
          ],
        ),
        GoRoute(
          path: '/notifications',
          name: 'notifications',
          builder: (BuildContext context, GoRouterState state) =>
              const NotificationsScreen(),
          routes: <RouteBase>[
            GoRoute(
              path: 'preferences',
              name: 'notification-preferences',
              builder: (BuildContext context, GoRouterState state) =>
                  const NotificationPreferencesScreen(),
            ),
          ],
        ),
        GoRoute(
          path: '/reports',
          name: 'reports',
          builder: (BuildContext context, GoRouterState state) =>
              const ReportsScreen(),
          routes: <RouteBase>[
            GoRoute(
              path: ':id',
              name: 'report-detail',
              builder: (BuildContext context, GoRouterState state) =>
                  ReportDetailScreen(id: state.pathParameters['id'] ?? ''),
            ),
          ],
        ),
        GoRoute(
          path: '/assessments',
          name: 'assessments',
          builder: (BuildContext context, GoRouterState state) =>
              AssessmentResultsScreen(studentId: _studentIdOf(state)),
        ),
        GoRoute(
          path: '/examinations',
          name: 'examinations',
          builder: (BuildContext context, GoRouterState state) =>
              ExaminationListScreen(studentId: _studentIdOf(state)),
          routes: <RouteBase>[
            GoRoute(
              path: 'results',
              name: 'examination-results',
              builder: (BuildContext context, GoRouterState state) =>
                  ExaminationResultsScreen(studentId: _studentIdOf(state)),
            ),
          ],
        ),
        GoRoute(
          path: '/scholarships',
          name: 'scholarships',
          builder: (BuildContext context, GoRouterState state) =>
              ScholarshipProgramsScreen(studentId: _studentIdOf(state)),
          routes: <RouteBase>[
            GoRoute(
              path: 'status',
              name: 'scholarship-status',
              builder: (BuildContext context, GoRouterState state) =>
                  ScholarshipStatusScreen(studentId: _studentIdOf(state)),
            ),
            GoRoute(
              path: 'apply/:programId',
              name: 'scholarship-apply',
              builder: (BuildContext context, GoRouterState state) =>
                  ScholarshipApplicationScreen(
                    programId: state.pathParameters['programId'] ?? '',
                    studentId: _studentIdOf(state),
                  ),
            ),
          ],
        ),
        GoRoute(
          path: '/health',
          name: 'health',
          builder: (BuildContext context, GoRouterState state) =>
              HealthRecordsScreen(studentId: _studentIdOf(state)),
        ),
        GoRoute(
          path: '/profile',
          name: 'profile',
          builder: (BuildContext context, GoRouterState state) =>
              const ProfileScreen(),
          routes: <RouteBase>[
            GoRoute(
              path: 'notifications',
              name: 'profile-notifications',
              builder: (BuildContext context, GoRouterState state) =>
                  const NotificationPreferencesScreen(),
            ),
            GoRoute(
              path: 'language',
              name: 'profile-language',
              builder: (BuildContext context, GoRouterState state) =>
                  const LanguageScreen(),
            ),
            GoRoute(
              path: 'theme',
              name: 'profile-theme',
              builder: (BuildContext context, GoRouterState state) =>
                  const ThemeScreen(),
            ),
          ],
        ),
      ],
    );
  }

  final AuthBloc _authBloc;
  late final GoRouter _config;

  GoRouter get config => _config;

  String? _redirect(BuildContext context, GoRouterState state) =>
      resolveRedirect(
        auth: _authBloc.state,
        hasTenant: getIt<TenantProvider>().hasTenant,
        location: state.matchedLocation,
        uri: state.uri,
      );

  /// Pure redirect policy (tenant -> auth -> role gating), testable without
  /// building screens.
  @visibleForTesting
  static String? resolveRedirect({
    required AuthState auth,
    required bool hasTenant,
    required String location,
    required Uri uri,
  }) {
    // Wait for bootstrap before redirecting.
    if (!auth.isResolved) {
      return null;
    }

    // PRC-M469: a biometric-locked session must stay on /lock until unlocked;
    // no other route (including deep links) may render PII first.
    if (auth.isLocked) {
      return location == '/lock' ? null : '/lock';
    }
    // Once unlocked/unauthenticated, never strand the user on /lock.
    if (location == '/lock') {
      return auth.isAuthenticated ? '/' : '/login';
    }

    final bool atTenant = location == '/tenant';
    final bool atLogin = location == '/login';

    if (!hasTenant) {
      return atTenant ? null : '/tenant';
    }

    if (!auth.isAuthenticated) {
      return atLogin ? null : loginLocationFor(uri);
    }

    if (atLogin) {
      final String? back = safeReturnPath(uri.queryParameters['from']);
      if (back != null &&
          isStaffRoute(Uri.parse(back).path) &&
          !auth.canUseStaffFeatures) {
        return _homeFor(auth);
      }
      return back ?? '/';
    }
    // Role gating (PRC-M040): portal users cannot open staff screens,
    // including via deep link.
    if (isStaffRoute(location) && !auth.canUseStaffFeatures) {
      return _homeFor(auth);
    }

    // Profile → workspace switch lands on `/tenant?switch=1`. Without the
    // query, an already-configured session still returns home.
    if (atTenant && uri.queryParameters['switch'] != '1') {
      return '/';
    }
    return null;
  }

  static String _homeFor(AuthState auth) =>
      isPortalOnly(auth.roles) ? '/parent' : '/';

  /// `/login` location that remembers [target] so a logged-out cold-start
  /// deep link resumes after sign-in (PRC-L006).
  static String loginLocationFor(Uri target) {
    final String from = target.toString();
    if (from == '/' || safeReturnPath(from) == null) {
      return '/login';
    }
    return Uri(
      path: '/login',
      queryParameters: <String, String>{'from': from},
    ).toString();
  }

  /// Accepts only in-app absolute paths (no scheme/host, no `//` or `\`),
  /// and never the auth screens themselves, to avoid open redirects/loops.
  static String? safeReturnPath(String? raw) {
    if (raw == null) {
      return null;
    }
    final String value = raw.trim();
    if (!value.startsWith('/') ||
        value.startsWith('//') ||
        value.contains(r'\')) {
      return null;
    }
    final Uri? uri = Uri.tryParse(value);
    if (uri == null || uri.hasScheme || uri.hasAuthority) {
      return null;
    }
    if (uri.path == '/login' || uri.path == '/tenant') {
      return null;
    }
    return value;
  }

  /// Child chosen on the parent home. Query only — no client tenant id.
  String? _parentStudentId(GoRouterState state) {
    final String raw = state.uri.queryParameters['studentId']?.trim() ?? '';
    return raw.isEmpty ? null : raw;
  }

  /// Query `studentId` wins. Otherwise the device-local selection is used so
  /// home tiles and deep links share one student.
  String _studentIdOf(GoRouterState state) {
    final String fromQuery =
        state.uri.queryParameters['studentId']?.trim() ?? '';
    if (fromQuery.isNotEmpty) {
      return fromQuery;
    }
    if (getIt.isRegistered<SelectedStudentStore>()) {
      return getIt<SelectedStudentStore>().studentId?.trim() ?? '';
    }
    return '';
  }
}

/// Bridges [AuthBloc] state changes to a [Listenable] consumed by GoRouter.
class _AuthListenable extends ChangeNotifier {
  _AuthListenable(this._bloc) {
    _subscription = _bloc.stream.listen((_) => notifyListeners());
  }

  final AuthBloc _bloc;
  late final StreamSubscription<AuthState> _subscription;

  @override
  void dispose() {
    _subscription.cancel();
    super.dispose();
  }
}
