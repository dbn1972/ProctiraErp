// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Tamil (`ta`).
class AppLocalizationsTa extends AppLocalizations {
  AppLocalizationsTa([String locale = 'ta']) : super(locale);

  @override
  String get appTitle => 'ProctiraERP';

  @override
  String get home => 'முகப்பு';

  @override
  String get attendance => 'வருகை';

  @override
  String get students => 'மாணவர்கள்';

  @override
  String get institutions => 'நிறுவனங்கள்';

  @override
  String get notifications => 'அறிவிப்புகள்';

  @override
  String get reports => 'அறிக்கைகள்';

  @override
  String get assessments => 'மதிப்பீடுகள்';

  @override
  String get examinations => 'தேர்வுகள்';

  @override
  String get scholarships => 'உதவித்தொகை';

  @override
  String get healthRecords => 'சுகாதார பதிவுகள்';

  @override
  String get profile => 'சுயவிவரம்';

  @override
  String get settings => 'அமைப்புகள்';

  @override
  String get login => 'உள்நுழைவு';

  @override
  String get logout => 'வெளியேறு';

  @override
  String get loading => 'ஏற்றுகிறது…';

  @override
  String get retry => 'மீண்டும் முயற்சி';

  @override
  String get error => 'ஏதோ தவறு நடந்தது';

  @override
  String get noData => 'தரவு இல்லை';

  @override
  String get save => 'சேமி';

  @override
  String get cancel => 'ரத்து';

  @override
  String get submit => 'சமர்ப்பி';

  @override
  String get language => 'மொழி';

  @override
  String get theme => 'தீம்';

  @override
  String get lightTheme => 'ஒளி';

  @override
  String get darkTheme => 'இருள்';

  @override
  String get systemTheme => 'கணினி';

  @override
  String get notificationPreferences => 'அறிவிப்பு விருப்பங்கள்';

  @override
  String get offline => 'ஆஃப்லைன்';

  @override
  String get syncing => 'ஒத்திசைக்கிறது…';

  @override
  String get syncComplete => 'ஒத்திசைவு முடிந்தது';

  @override
  String get conflictDetected => 'முரண்பாடு கண்டறியப்பட்டது';

  @override
  String get keepLocal => 'உள்ளூர் வைத்திரு';

  @override
  String get keepServer => 'சர்வர் வைத்திரு';

  @override
  String get upcoming => 'வரவிருக்கும்';

  @override
  String get results => 'முடிவுகள்';

  @override
  String get apply => 'விண்ணப்பி';

  @override
  String get status => 'நிலை';

  @override
  String get pending => 'நிலுவையில்';

  @override
  String get approved => 'ஒப்புதல்';

  @override
  String get rejected => 'நிராகரிக்கப்பட்டது';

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
  String get confirm => 'உறுதிப்படுத்து';

  @override
  String get tryAgain => 'மீண்டும் முயற்சிக்கவும்';

  @override
  String get conflictLocal => 'உள்ளூர்';

  @override
  String get conflictServer => 'சேவையகம்';

  @override
  String filterAllOf(String label) {
    return 'அனைத்து $label';
  }

  @override
  String get attendanceSelectClassFirst =>
      'முதலில் ஒரு வகுப்பைத் தேர்ந்தெடுத்து கல்விக் காலத்தை உள்ளிடவும்.';

  @override
  String attendanceMarked(String name, String status) {
    return '$name $status எனக் குறிக்கப்பட்டார்';
  }

  @override
  String attendanceCommentFor(String name) {
    return '$name க்கான கருத்து';
  }

  @override
  String get attendanceMarkAllPresentTitle =>
      'அனைவரையும் வருகை எனக் குறிக்கவா?';

  @override
  String get attendanceAllPresent => 'அனைவரும் வருகை';

  @override
  String get unlock => 'திற';

  @override
  String get signOut => 'வெளியேறு';

  @override
  String get signIn => 'உள்நுழை';

  @override
  String get loginFailed =>
      'உள்நுழைய முடியவில்லை. இணைப்பைச் சரிபார்த்து மீண்டும் முயற்சிக்கவும்.';

  @override
  String get loginBiometricNeedsPassword =>
      'பயோமெட்ரிக்கைப் பயன்படுத்தும் முன் ஒருமுறை கடவுச்சொல்லுடன் உள்நுழையவும்.';

  @override
  String get unlockWithFingerprint => 'கைரேகை மூலம் திற';

  @override
  String get examInstructions => 'அறிவுறுத்தல்கள்';

  @override
  String get examinationResultsTitle => 'தேர்வு முடிவுகள்';

  @override
  String get homeGreeting => 'வணக்கம் 👋';

  @override
  String get homeQuickActions => 'விரைவுச் செயல்கள்';

  @override
  String get homeServices => 'சேவைகள்';

  @override
  String get institution => 'நிறுவனம்';

  @override
  String get statusActive => 'செயலில்';

  @override
  String get institutionsNoneCached => 'சேமிக்கப்பட்ட நிறுவனங்கள் இல்லை.';

  @override
  String get pullToFetchLatest => 'சமீபத்திய தரவைப் பெற கீழே இழுக்கவும்.';

  @override
  String get savePreferences => 'விருப்பங்களைச் சேமி';

  @override
  String get preferencesSaveFailed =>
      'இந்தச் சாதனத்தில் விருப்பங்களைச் சேமிக்க முடியவில்லை.';

  @override
  String get parentSelectChildFirst =>
      'முதலில் இணைக்கப்பட்ட குழந்தையைத் தேர்ந்தெடுக்கவும்';

  @override
  String get parentPortal => 'பெற்றோர் தளம்';

  @override
  String get parentSchoolConnection => 'உங்கள் பள்ளி இணைப்பு';

  @override
  String get parentChild => 'குழந்தை';

  @override
  String get parentNoChildren => 'இன்னும் எந்தக் குழந்தையும் இணைக்கப்படவில்லை';

  @override
  String get deviceDefault => 'சாதன இயல்புநிலை';

  @override
  String get report => 'அறிக்கை';

  @override
  String get reportSavedOnDevice =>
      'அறிக்கை இந்தச் சாதனத்தில் சேமிக்கப்பட்டது.';

  @override
  String get refreshStatus => 'நிலையைப் புதுப்பி';

  @override
  String get reportToday => 'இன்று';

  @override
  String get reportByGrade => 'வகுப்பு வாரியாக';

  @override
  String get scholarshipChooseStudent =>
      'சமர்ப்பிக்கும் முன் ஒரு மாணவரைத் தேர்ந்தெடுக்கவும்.';

  @override
  String get scholarshipAgreeTerms =>
      'விதிமுறைகளையும் நிபந்தனைகளையும் ஏற்கவும்';

  @override
  String get applyForScholarship => 'உதவித்தொகைக்கு விண்ணப்பிக்கவும்';

  @override
  String get scholarshipSubmitted =>
      'விண்ணப்பம் வெற்றிகரமாகச் சமர்ப்பிக்கப்பட்டது!';

  @override
  String get uploadDocuments => 'ஆவணங்களைப் பதிவேற்று';

  @override
  String get scholarshipApplication => 'உதவித்தொகை விண்ணப்பம்';

  @override
  String get scholarshipStatusTitle => 'உதவித்தொகை நிலை';

  @override
  String get scanDocument => 'ஆவணத்தை ஸ்கேன் செய்';

  @override
  String get enrollmentHistory => 'சேர்க்கை வரலாறு';

  @override
  String get studentProfile => 'மாணவர் சுயவிவரம்';

  @override
  String get viewEnrollmentHistory => 'சேர்க்கை வரலாற்றைக் காண்க';

  @override
  String get captureDocument => 'ஆவணத்தைப் படமெடு';

  @override
  String get tenantUnsyncedTitle => 'இந்தச் சாதனத்தில் ஒத்திசைக்கப்படாத பணி';

  @override
  String get tenantStayAndKeep => 'இருந்து அதை வைத்திரு';

  @override
  String get tenantDiscardAndSwitch => 'நிராகரித்து மாற்று';

  @override
  String get attendanceSummaryTitle => 'வருகைச் சுருக்கம்';

  @override
  String get attendanceSummaryNoRecords =>
      'இந்தக் காலத்தில் வருகை எதுவும் பதிவு செய்யப்படவில்லை.';
}
