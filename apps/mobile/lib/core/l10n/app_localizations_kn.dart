// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Kannada (`kn`).
class AppLocalizationsKn extends AppLocalizations {
  AppLocalizationsKn([String locale = 'kn']) : super(locale);

  @override
  String get appTitle => 'ProctiraERP';

  @override
  String get home => 'ಮುಖಪುಟ';

  @override
  String get attendance => 'ಹಾಜರಾತಿ';

  @override
  String get students => 'ವಿದ್ಯಾರ್ಥಿಗಳು';

  @override
  String get institutions => 'ಸಂಸ್ಥೆಗಳು';

  @override
  String get notifications => 'ಅಧಿಸೂಚನೆಗಳು';

  @override
  String get reports => 'ವರದಿಗಳು';

  @override
  String get assessments => 'ಮೌಲ್ಯಮಾಪನ';

  @override
  String get examinations => 'ಪರೀಕ್ಷೆಗಳು';

  @override
  String get scholarships => 'ವಿದ್ಯಾರ್ಥಿವೇತನ';

  @override
  String get healthRecords => 'ಆರೋಗ್ಯ ದಾಖಲೆಗಳು';

  @override
  String get profile => 'ಪ್ರೊಫೈಲ್';

  @override
  String get settings => 'ಸೆಟ್ಟಿಂಗ್‌ಗಳು';

  @override
  String get login => 'ಲಾಗಿನ್';

  @override
  String get logout => 'ಲಾಗೌಟ್';

  @override
  String get loading => 'ಲೋಡ್ ಆಗುತ್ತಿದೆ…';

  @override
  String get retry => 'ಮರುಪ್ರಯತ್ನ';

  @override
  String get error => 'ಏನೋ ತಪ್ಪಾಗಿದೆ';

  @override
  String get noData => 'ಡೇಟಾ ಲಭ್ಯವಿಲ್ಲ';

  @override
  String get save => 'ಉಳಿಸಿ';

  @override
  String get cancel => 'ರದ್ದು';

  @override
  String get submit => 'ಸಲ್ಲಿಸಿ';

  @override
  String get language => 'ಭಾಷೆ';

  @override
  String get theme => 'ಥೀಮ್';

  @override
  String get lightTheme => 'ಲೈಟ್';

  @override
  String get darkTheme => 'ಡಾರ್ಕ್';

  @override
  String get systemTheme => 'ಸಿಸ್ಟಮ್';

  @override
  String get notificationPreferences => 'ಅಧಿಸೂಚನೆ ಆದ್ಯತೆಗಳು';

  @override
  String get offline => 'ಆಫ್‌ಲೈನ್';

  @override
  String get syncing => 'ಸಿಂಕ್ ಆಗುತ್ತಿದೆ…';

  @override
  String get syncComplete => 'ಸಿಂಕ್ ಪೂರ್ಣ';

  @override
  String get conflictDetected => 'ಸಂಘರ್ಷ ಪತ್ತೆಯಾಗಿದೆ';

  @override
  String get keepLocal => 'ಸ್ಥಳೀಯ ಇಡಿ';

  @override
  String get keepServer => 'ಸರ್ವರ್ ಇಡಿ';

  @override
  String get upcoming => 'ಮುಂಬರುವ';

  @override
  String get results => 'ಫಲಿತಾಂಶ';

  @override
  String get apply => 'ಅರ್ಜಿ';

  @override
  String get status => 'ಸ್ಥಿತಿ';

  @override
  String get pending => 'ಬಾಕಿ';

  @override
  String get approved => 'ಅನುಮೋದಿಸಲಾಗಿದೆ';

  @override
  String get rejected => 'ತಿರಸ್ಕರಿಸಲಾಗಿದೆ';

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
  String get confirm => 'ದೃಢೀಕರಿಸಿ';

  @override
  String get tryAgain => 'ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ';

  @override
  String get conflictLocal => 'ಸ್ಥಳೀಯ';

  @override
  String get conflictServer => 'ಸರ್ವರ್';

  @override
  String filterAllOf(String label) {
    return 'ಎಲ್ಲಾ $label';
  }

  @override
  String get attendanceSelectClassFirst =>
      'ಮೊದಲು ತರಗತಿಯನ್ನು ಆಯ್ಕೆಮಾಡಿ ಮತ್ತು ಶೈಕ್ಷಣಿಕ ಅವಧಿಯನ್ನು ನಮೂದಿಸಿ.';

  @override
  String attendanceMarked(String name, String status) {
    return '$name ಅವರನ್ನು $status ಎಂದು ಗುರುತಿಸಲಾಗಿದೆ';
  }

  @override
  String attendanceCommentFor(String name) {
    return '$name ಅವರಿಗೆ ಟಿಪ್ಪಣಿ';
  }

  @override
  String get attendanceMarkAllPresentTitle =>
      'ಎಲ್ಲರನ್ನೂ ಹಾಜರು ಎಂದು ಗುರುತಿಸಬೇಕೆ?';

  @override
  String get attendanceAllPresent => 'ಎಲ್ಲರೂ ಹಾಜರು';

  @override
  String get unlock => 'ಅನ್‌ಲಾಕ್ ಮಾಡಿ';

  @override
  String get signOut => 'ಸೈನ್ ಔಟ್ ಮಾಡಿ';

  @override
  String get signIn => 'ಸೈನ್ ಇನ್ ಮಾಡಿ';

  @override
  String get loginFailed =>
      'ಸೈನ್ ಇನ್ ಆಗಲಿಲ್ಲ. ನೆಟ್‌ವರ್ಕ್ ಪರಿಶೀಲಿಸಿ ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ.';

  @override
  String get loginBiometricNeedsPassword =>
      'ಬಯೋಮೆಟ್ರಿಕ್ ಬಳಸುವ ಮೊದಲು ಒಮ್ಮೆ ಪಾಸ್‌ವರ್ಡ್‌ನೊಂದಿಗೆ ಸೈನ್ ಇನ್ ಮಾಡಿ.';

  @override
  String get unlockWithFingerprint => 'ಬೆರಳಚ್ಚಿನಿಂದ ಅನ್‌ಲಾಕ್ ಮಾಡಿ';

  @override
  String get examInstructions => 'ಸೂಚನೆಗಳು';

  @override
  String get examinationResultsTitle => 'ಪರೀಕ್ಷಾ ಫಲಿತಾಂಶಗಳು';

  @override
  String get homeGreeting => 'ನಮಸ್ಕಾರ 👋';

  @override
  String get homeQuickActions => 'ತ್ವರಿತ ಕ್ರಿಯೆಗಳು';

  @override
  String get homeServices => 'ಸೇವೆಗಳು';

  @override
  String get institution => 'ಸಂಸ್ಥೆ';

  @override
  String get statusActive => 'ಸಕ್ರಿಯ';

  @override
  String get institutionsNoneCached => 'ಯಾವುದೇ ಸಂಸ್ಥೆ ಉಳಿಸಲಾಗಿಲ್ಲ.';

  @override
  String get pullToFetchLatest => 'ಇತ್ತೀಚಿನ ಡೇಟಾ ಪಡೆಯಲು ಕೆಳಗೆ ಎಳೆಯಿರಿ.';

  @override
  String get savePreferences => 'ಆದ್ಯತೆಗಳನ್ನು ಉಳಿಸಿ';

  @override
  String get preferencesSaveFailed => 'ಈ ಸಾಧನದಲ್ಲಿ ಆದ್ಯತೆಗಳನ್ನು ಉಳಿಸಲಾಗಲಿಲ್ಲ.';

  @override
  String get parentSelectChildFirst => 'ಮೊದಲು ಲಿಂಕ್ ಮಾಡಿದ ಮಗುವನ್ನು ಆಯ್ಕೆಮಾಡಿ';

  @override
  String get parentPortal => 'ಪೋಷಕರ ಪೋರ್ಟಲ್';

  @override
  String get parentSchoolConnection => 'ನಿಮ್ಮ ಶಾಲಾ ಸಂಪರ್ಕ';

  @override
  String get parentChild => 'ಮಗು';

  @override
  String get parentNoChildren => 'ಇನ್ನೂ ಯಾವುದೇ ಮಗುವನ್ನು ಲಿಂಕ್ ಮಾಡಿಲ್ಲ';

  @override
  String get deviceDefault => 'ಸಾಧನದ ಡೀಫಾಲ್ಟ್';

  @override
  String get report => 'ವರದಿ';

  @override
  String get reportSavedOnDevice => 'ವರದಿಯನ್ನು ಈ ಸಾಧನದಲ್ಲಿ ಉಳಿಸಲಾಗಿದೆ.';

  @override
  String get refreshStatus => 'ಸ್ಥಿತಿಯನ್ನು ರಿಫ್ರೆಶ್ ಮಾಡಿ';

  @override
  String get reportToday => 'ಇಂದು';

  @override
  String get reportByGrade => 'ತರಗತಿಯ ಪ್ರಕಾರ';

  @override
  String get scholarshipChooseStudent =>
      'ಸಲ್ಲಿಸುವ ಮೊದಲು ವಿದ್ಯಾರ್ಥಿಯನ್ನು ಆಯ್ಕೆಮಾಡಿ.';

  @override
  String get scholarshipAgreeTerms =>
      'ದಯವಿಟ್ಟು ನಿಯಮಗಳು ಮತ್ತು ಷರತ್ತುಗಳಿಗೆ ಒಪ್ಪಿಗೆ ನೀಡಿ';

  @override
  String get applyForScholarship => 'ವಿದ್ಯಾರ್ಥಿವೇತನಕ್ಕೆ ಅರ್ಜಿ ಸಲ್ಲಿಸಿ';

  @override
  String get scholarshipSubmitted => 'ಅರ್ಜಿ ಯಶಸ್ವಿಯಾಗಿ ಸಲ್ಲಿಕೆಯಾಗಿದೆ!';

  @override
  String get uploadDocuments => 'ದಾಖಲೆಗಳನ್ನು ಅಪ್‌ಲೋಡ್ ಮಾಡಿ';

  @override
  String get scholarshipApplication => 'ವಿದ್ಯಾರ್ಥಿವೇತನ ಅರ್ಜಿ';

  @override
  String get scholarshipStatusTitle => 'ವಿದ್ಯಾರ್ಥಿವೇತನ ಸ್ಥಿತಿ';

  @override
  String get scanDocument => 'ದಾಖಲೆಯನ್ನು ಸ್ಕ್ಯಾನ್ ಮಾಡಿ';

  @override
  String get enrollmentHistory => 'ದಾಖಲಾತಿ ಇತಿಹಾಸ';

  @override
  String get studentProfile => 'ವಿದ್ಯಾರ್ಥಿ ಪ್ರೊಫೈಲ್';

  @override
  String get viewEnrollmentHistory => 'ದಾಖಲಾತಿ ಇತಿಹಾಸ ನೋಡಿ';

  @override
  String get captureDocument => 'ದಾಖಲೆಯನ್ನು ಸೆರೆಹಿಡಿಯಿರಿ';

  @override
  String get tenantUnsyncedTitle => 'ಈ ಸಾಧನದಲ್ಲಿ ಸಿಂಕ್ ಆಗದ ಕೆಲಸ';

  @override
  String get tenantStayAndKeep => 'ಇಲ್ಲೇ ಇದ್ದು ಅದನ್ನು ಉಳಿಸಿ';

  @override
  String get tenantDiscardAndSwitch => 'ತ್ಯಜಿಸಿ ಬದಲಾಯಿಸಿ';

  @override
  String get attendanceSummaryTitle => 'ಹಾಜರಾತಿ ಸಾರಾಂಶ';

  @override
  String get attendanceSummaryNoRecords =>
      'ಈ ಅವಧಿಯಲ್ಲಿ ಯಾವುದೇ ಹಾಜರಾತಿ ದಾಖಲಾಗಿಲ್ಲ.';
}
