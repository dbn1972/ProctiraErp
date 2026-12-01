// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Marathi (`mr`).
class AppLocalizationsMr extends AppLocalizations {
  AppLocalizationsMr([String locale = 'mr']) : super(locale);

  @override
  String get appTitle => 'ProctiraERP';

  @override
  String get home => 'मुख्यपृष्ठ';

  @override
  String get attendance => 'उपस्थिती';

  @override
  String get students => 'विद्यार्थी';

  @override
  String get institutions => 'संस्था';

  @override
  String get notifications => 'सूचना';

  @override
  String get reports => 'अहवाल';

  @override
  String get assessments => 'मूल्यमापन';

  @override
  String get examinations => 'परीक्षा';

  @override
  String get scholarships => 'शिष्यवृत्ती';

  @override
  String get healthRecords => 'आरोग्य नोंदी';

  @override
  String get profile => 'प्रोफाइल';

  @override
  String get settings => 'सेटिंग्ज';

  @override
  String get login => 'लॉगिन';

  @override
  String get logout => 'लॉगआउट';

  @override
  String get loading => 'लोड होत आहे…';

  @override
  String get retry => 'पुन्हा प्रयत्न करा';

  @override
  String get error => 'काहीतरी चूक झाली';

  @override
  String get noData => 'डेटा उपलब्ध नाही';

  @override
  String get save => 'जतन करा';

  @override
  String get cancel => 'रद्द करा';

  @override
  String get submit => 'सबमिट करा';

  @override
  String get language => 'भाषा';

  @override
  String get theme => 'थीम';

  @override
  String get lightTheme => 'लाइट';

  @override
  String get darkTheme => 'डार्क';

  @override
  String get systemTheme => 'सिस्टम';

  @override
  String get notificationPreferences => 'सूचना प्राधान्ये';

  @override
  String get offline => 'ऑफलाइन';

  @override
  String get syncing => 'सिंक होत आहे…';

  @override
  String get syncComplete => 'सिंक पूर्ण';

  @override
  String get conflictDetected => 'विरोध आढळला';

  @override
  String get keepLocal => 'स्थानिक ठेवा';

  @override
  String get keepServer => 'सर्व्हर ठेवा';

  @override
  String get upcoming => 'आगामी';

  @override
  String get results => 'निकाल';

  @override
  String get apply => 'अर्ज करा';

  @override
  String get status => 'स्थिती';

  @override
  String get pending => 'प्रलंबित';

  @override
  String get approved => 'मंजूर';

  @override
  String get rejected => 'नाकारले';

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
  String get confirm => 'पुष्टी करा';

  @override
  String get tryAgain => 'पुन्हा प्रयत्न करा';

  @override
  String get conflictLocal => 'स्थानिक';

  @override
  String get conflictServer => 'सर्व्हर';

  @override
  String filterAllOf(String label) {
    return 'सर्व $label';
  }

  @override
  String get attendanceSelectClassFirst =>
      'आधी वर्ग निवडा आणि शैक्षणिक कालावधी भरा.';

  @override
  String attendanceMarked(String name, String status) {
    return '$name यांना $status म्हणून नोंदवले';
  }

  @override
  String attendanceCommentFor(String name) {
    return '$name साठी टिप्पणी';
  }

  @override
  String get attendanceMarkAllPresentTitle =>
      'सर्वांना उपस्थित म्हणून नोंदवायचे?';

  @override
  String get attendanceAllPresent => 'सर्व उपस्थित';

  @override
  String get unlock => 'अनलॉक करा';

  @override
  String get signOut => 'साइन आउट करा';

  @override
  String get signIn => 'साइन इन करा';

  @override
  String get loginFailed =>
      'साइन इन करता आले नाही. नेटवर्क तपासा आणि पुन्हा प्रयत्न करा.';

  @override
  String get loginBiometricNeedsPassword =>
      'बायोमेट्रिक्स वापरण्यापूर्वी एकदा पासवर्डने साइन इन करा.';

  @override
  String get unlockWithFingerprint => 'फिंगरप्रिंटने अनलॉक करा';

  @override
  String get examInstructions => 'सूचना';

  @override
  String get examinationResultsTitle => 'परीक्षा निकाल';

  @override
  String get homeGreeting => 'नमस्कार 👋';

  @override
  String get homeQuickActions => 'झटपट क्रिया';

  @override
  String get homeServices => 'सेवा';

  @override
  String get institution => 'संस्था';

  @override
  String get statusActive => 'सक्रिय';

  @override
  String get institutionsNoneCached => 'कोणतीही संस्था जतन केलेली नाही.';

  @override
  String get pullToFetchLatest => 'नवीनतम डेटा मिळवण्यासाठी खाली ओढा.';

  @override
  String get savePreferences => 'प्राधान्ये जतन करा';

  @override
  String get preferencesSaveFailed =>
      'या डिव्हाइसवर प्राधान्ये जतन करता आली नाहीत.';

  @override
  String get parentSelectChildFirst => 'आधी जोडलेले मूल निवडा';

  @override
  String get parentPortal => 'पालक पोर्टल';

  @override
  String get parentSchoolConnection => 'तुमचे शाळा कनेक्शन';

  @override
  String get parentChild => 'मूल';

  @override
  String get parentNoChildren => 'अद्याप कोणतेही मूल जोडलेले नाही';

  @override
  String get deviceDefault => 'डिव्हाइस डीफॉल्ट';

  @override
  String get report => 'अहवाल';

  @override
  String get reportSavedOnDevice => 'अहवाल या डिव्हाइसवर जतन झाला.';

  @override
  String get refreshStatus => 'स्थिती रीफ्रेश करा';

  @override
  String get reportToday => 'आज';

  @override
  String get reportByGrade => 'इयत्तेनुसार';

  @override
  String get scholarshipChooseStudent => 'सबमिट करण्यापूर्वी विद्यार्थी निवडा.';

  @override
  String get scholarshipAgreeTerms => 'कृपया अटी व शर्ती मान्य करा';

  @override
  String get applyForScholarship => 'शिष्यवृत्तीसाठी अर्ज करा';

  @override
  String get scholarshipSubmitted => 'अर्ज यशस्वीरित्या सबमिट झाला!';

  @override
  String get uploadDocuments => 'कागदपत्रे अपलोड करा';

  @override
  String get scholarshipApplication => 'शिष्यवृत्ती अर्ज';

  @override
  String get scholarshipStatusTitle => 'शिष्यवृत्ती स्थिती';

  @override
  String get scanDocument => 'कागदपत्र स्कॅन करा';

  @override
  String get enrollmentHistory => 'प्रवेश इतिहास';

  @override
  String get studentProfile => 'विद्यार्थी प्रोफाइल';

  @override
  String get viewEnrollmentHistory => 'प्रवेश इतिहास पहा';

  @override
  String get captureDocument => 'कागदपत्र कॅप्चर करा';

  @override
  String get tenantUnsyncedTitle => 'या डिव्हाइसवर सिंक न झालेले काम';

  @override
  String get tenantStayAndKeep => 'थांबा आणि ते ठेवा';

  @override
  String get tenantDiscardAndSwitch => 'टाकून द्या आणि बदला';

  @override
  String get attendanceSummaryTitle => 'उपस्थिती सारांश';

  @override
  String get attendanceSummaryNoRecords =>
      'या कालावधीत कोणतीही उपस्थिती नोंदवलेली नाही.';
}
