// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for English (`en`).
class AppLocalizationsEn extends AppLocalizations {
  AppLocalizationsEn([String locale = 'en']) : super(locale);

  @override
  String get appTitle => 'ProctiraERP';

  @override
  String get home => 'Home';

  @override
  String get attendance => 'Attendance';

  @override
  String get students => 'Students';

  @override
  String get institutions => 'Institutions';

  @override
  String get notifications => 'Notifications';

  @override
  String get reports => 'Reports';

  @override
  String get assessments => 'Assessments';

  @override
  String get examinations => 'Examinations';

  @override
  String get scholarships => 'Scholarships';

  @override
  String get healthRecords => 'Health Records';

  @override
  String get profile => 'Profile';

  @override
  String get settings => 'Settings';

  @override
  String get login => 'Login';

  @override
  String get logout => 'Logout';

  @override
  String get loading => 'Loading…';

  @override
  String get retry => 'Retry';

  @override
  String get error => 'Something went wrong';

  @override
  String get noData => 'No data available';

  @override
  String get save => 'Save';

  @override
  String get cancel => 'Cancel';

  @override
  String get submit => 'Submit';

  @override
  String get language => 'Language';

  @override
  String get theme => 'Theme';

  @override
  String get lightTheme => 'Light';

  @override
  String get darkTheme => 'Dark';

  @override
  String get systemTheme => 'System';

  @override
  String get notificationPreferences => 'Notification Preferences';

  @override
  String get offline => 'Offline';

  @override
  String get syncing => 'Syncing…';

  @override
  String get syncComplete => 'Sync complete';

  @override
  String get conflictDetected => 'Conflict detected';

  @override
  String get keepLocal => 'Keep local';

  @override
  String get keepServer => 'Keep server';

  @override
  String get upcoming => 'Upcoming';

  @override
  String get results => 'Results';

  @override
  String get apply => 'Apply';

  @override
  String get status => 'Status';

  @override
  String get pending => 'Pending';

  @override
  String get approved => 'Approved';

  @override
  String get rejected => 'Rejected';

  @override
  String syncPendingCount(int count) {
    return '$count change(s) waiting to sync';
  }

  @override
  String syncFailedCount(int count) {
    return '$count change(s) not sent to the server';
  }

  @override
  String syncConflictCount(int count) {
    return '$count change(s) conflict with the server';
  }

  @override
  String get syncFailedHelp =>
      'These changes are saved on this device only. Retry to send them.';

  @override
  String get syncConflictHelp =>
      'Someone else changed these records. Choose which version to keep.';

  @override
  String get retrySync => 'Retry sync';

  @override
  String get reviewConflicts => 'Review conflicts';

  @override
  String get syncStatusSynced => 'Synced';

  @override
  String get syncStatusSavedOnDevice => 'Saved on device, waiting to sync';

  @override
  String get syncStatusFailed => 'Not sent: sync failed';

  @override
  String get syncStatusConflict => 'Conflict with server';

  @override
  String get notMarked => 'Not marked';

  @override
  String get documentType => 'Document type';

  @override
  String get documentCategoryBirthCertificate => 'Birth certificate';

  @override
  String get documentCategoryTransferCertificate => 'Transfer certificate';

  @override
  String get documentCategoryPassport => 'Passport';

  @override
  String get documentCategoryNationalId => 'National ID';

  @override
  String get documentCategoryMedical => 'Medical record';

  @override
  String get documentCategoryAddressProof => 'Address proof';

  @override
  String get documentCategoryPreviousMarksheet => 'Previous marksheet';

  @override
  String get documentCategoryOther => 'Other';

  @override
  String get documentSaveAndUpload => 'Save and upload';

  @override
  String get documentSaving => 'Saving…';

  @override
  String get documentUploadHelp =>
      'The scan is saved on this device and uploads to the student record when you are online. If an upload fails it is listed under sync status with a Retry option.';

  @override
  String get documentSavedSnack =>
      'Document saved on this device. It will upload when you are online.';

  @override
  String get documentStudentMissing =>
      'This student is not available offline, so the document was not saved.';

  @override
  String get documentSaveFailed => 'Could not save the document';

  @override
  String get confirm => 'Confirm';

  @override
  String get tryAgain => 'Try again';

  @override
  String get conflictLocal => 'Local';

  @override
  String get conflictServer => 'Server';

  @override
  String filterAllOf(String label) {
    return 'All ${label}s';
  }

  @override
  String get attendanceSelectClassFirst =>
      'Select a class and enter the academic period first.';

  @override
  String attendanceMarked(String name, String status) {
    return 'Marked $name as $status';
  }

  @override
  String attendanceCommentFor(String name) {
    return 'Comment for $name';
  }

  @override
  String get attendanceMarkAllPresentTitle => 'Mark all present?';

  @override
  String get attendanceAllPresent => 'All present';

  @override
  String get unlock => 'Unlock';

  @override
  String get signOut => 'Sign out';

  @override
  String get signIn => 'Sign in';

  @override
  String get loginFailed => 'Unable to sign in. Check network and try again.';

  @override
  String get loginBiometricNeedsPassword =>
      'Sign in with password once before using biometrics.';

  @override
  String get unlockWithFingerprint => 'Unlock with fingerprint';

  @override
  String get examInstructions => 'Instructions';

  @override
  String get examinationResultsTitle => 'Examination results';

  @override
  String get homeGreeting => 'Namaskar 👋';

  @override
  String get homeQuickActions => 'Quick actions';

  @override
  String get homeServices => 'Services';

  @override
  String get institution => 'Institution';

  @override
  String get statusActive => 'Active';

  @override
  String get institutionsNoneCached => 'No institutions cached.';

  @override
  String get pullToFetchLatest => 'Pull down to fetch the latest data.';

  @override
  String get savePreferences => 'Save Preferences';

  @override
  String get preferencesSaveFailed =>
      'Could not save preferences on this device.';

  @override
  String get parentSelectChildFirst => 'Select a linked child first';

  @override
  String get parentPortal => 'Parent portal';

  @override
  String get parentSchoolConnection => 'Your school connection';

  @override
  String get parentChild => 'Child';

  @override
  String get parentNoChildren => 'No children linked yet';

  @override
  String get deviceDefault => 'Device default';

  @override
  String get report => 'Report';

  @override
  String get reportSavedOnDevice => 'Report saved to this device.';

  @override
  String get refreshStatus => 'Refresh Status';

  @override
  String get reportToday => 'Today';

  @override
  String get reportByGrade => 'By grade';

  @override
  String get scholarshipChooseStudent => 'Choose a student before submitting.';

  @override
  String get scholarshipAgreeTerms =>
      'Please agree to the terms and conditions';

  @override
  String get applyForScholarship => 'Apply for Scholarship';

  @override
  String get scholarshipSubmitted => 'Application submitted successfully!';

  @override
  String get uploadDocuments => 'Upload Documents';

  @override
  String get scholarshipApplication => 'Scholarship application';

  @override
  String get scholarshipStatusTitle => 'Scholarship status';

  @override
  String get scanDocument => 'Scan document';

  @override
  String get enrollmentHistory => 'Enrollment history';

  @override
  String get studentProfile => 'Student profile';

  @override
  String get viewEnrollmentHistory => 'View enrollment history';

  @override
  String get captureDocument => 'Capture document';

  @override
  String get tenantUnsyncedTitle => 'Unsynced work on this device';

  @override
  String get tenantStayAndKeep => 'Stay and keep it';

  @override
  String get tenantDiscardAndSwitch => 'Discard and switch';

  @override
  String get attendanceSummaryTitle => 'Attendance summary';

  @override
  String get attendanceSummaryNoRecords =>
      'No attendance was recorded in this period.';
}
