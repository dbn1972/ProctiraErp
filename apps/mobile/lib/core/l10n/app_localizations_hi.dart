// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Hindi (`hi`).
class AppLocalizationsHi extends AppLocalizations {
  AppLocalizationsHi([String locale = 'hi']) : super(locale);

  @override
  String get appTitle => 'ProctiraERP';

  @override
  String get home => 'होम';

  @override
  String get attendance => 'उपस्थिति';

  @override
  String get students => 'छात्र';

  @override
  String get institutions => 'संस्थान';

  @override
  String get notifications => 'सूचनाएं';

  @override
  String get reports => 'रिपोर्ट';

  @override
  String get assessments => 'मूल्यांकन';

  @override
  String get examinations => 'परीक्षा';

  @override
  String get scholarships => 'छात्रवृत्ति';

  @override
  String get healthRecords => 'स्वास्थ्य रिकॉर्ड';

  @override
  String get profile => 'प्रोफ़ाइल';

  @override
  String get settings => 'सेटिंग्स';

  @override
  String get login => 'लॉगिन';

  @override
  String get logout => 'लॉगआउट';

  @override
  String get loading => 'लोड हो रहा है…';

  @override
  String get retry => 'पुनः प्रयास';

  @override
  String get error => 'कुछ गलत हो गया';

  @override
  String get noData => 'कोई डेटा उपलब्ध नहीं';

  @override
  String get save => 'सहेजें';

  @override
  String get cancel => 'रद्द करें';

  @override
  String get submit => 'जमा करें';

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
  String get notificationPreferences => 'सूचना प्राथमिकताएं';

  @override
  String get offline => 'ऑफ़लाइन';

  @override
  String get syncing => 'सिंक हो रहा है…';

  @override
  String get syncComplete => 'सिंक पूर्ण';

  @override
  String get conflictDetected => 'विरोध पाया गया';

  @override
  String get keepLocal => 'स्थानीय रखें';

  @override
  String get keepServer => 'सर्वर रखें';

  @override
  String get upcoming => 'आगामी';

  @override
  String get results => 'परिणाम';

  @override
  String get apply => 'आवेदन करें';

  @override
  String get status => 'स्थिति';

  @override
  String get pending => 'लंबित';

  @override
  String get approved => 'स्वीकृत';

  @override
  String get rejected => 'अस्वीकृत';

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
  String get confirm => 'पुष्टि करें';

  @override
  String get tryAgain => 'फिर से कोशिश करें';

  @override
  String get conflictLocal => 'स्थानीय';

  @override
  String get conflictServer => 'सर्वर';

  @override
  String filterAllOf(String label) {
    return 'सभी $label';
  }

  @override
  String get attendanceSelectClassFirst =>
      'पहले एक कक्षा चुनें और शैक्षणिक अवधि दर्ज करें।';

  @override
  String attendanceMarked(String name, String status) {
    return '$name को $status चिह्नित किया';
  }

  @override
  String attendanceCommentFor(String name) {
    return '$name के लिए टिप्पणी';
  }

  @override
  String get attendanceMarkAllPresentTitle => 'सभी को उपस्थित चिह्नित करें?';

  @override
  String get attendanceAllPresent => 'सभी उपस्थित';

  @override
  String get unlock => 'अनलॉक करें';

  @override
  String get signOut => 'साइन आउट करें';

  @override
  String get signIn => 'साइन इन करें';

  @override
  String get loginFailed =>
      'साइन इन नहीं हो सका। नेटवर्क जांचें और फिर से कोशिश करें।';

  @override
  String get loginBiometricNeedsPassword =>
      'बायोमेट्रिक्स इस्तेमाल करने से पहले एक बार पासवर्ड से साइन इन करें।';

  @override
  String get unlockWithFingerprint => 'फिंगरप्रिंट से अनलॉक करें';

  @override
  String get examInstructions => 'निर्देश';

  @override
  String get examinationResultsTitle => 'परीक्षा परिणाम';

  @override
  String get homeGreeting => 'नमस्कार 👋';

  @override
  String get homeQuickActions => 'त्वरित कार्य';

  @override
  String get homeServices => 'सेवाएं';

  @override
  String get institution => 'संस्थान';

  @override
  String get statusActive => 'सक्रिय';

  @override
  String get institutionsNoneCached => 'कोई संस्थान सहेजा नहीं गया है।';

  @override
  String get pullToFetchLatest => 'नवीनतम डेटा पाने के लिए नीचे खींचें।';

  @override
  String get savePreferences => 'प्राथमिकताएं सहेजें';

  @override
  String get preferencesSaveFailed =>
      'इस डिवाइस पर प्राथमिकताएं सहेजी नहीं जा सकीं।';

  @override
  String get parentSelectChildFirst => 'पहले एक जुड़ा हुआ बच्चा चुनें';

  @override
  String get parentPortal => 'अभिभावक पोर्टल';

  @override
  String get parentSchoolConnection => 'आपका स्कूल कनेक्शन';

  @override
  String get parentChild => 'बच्चा';

  @override
  String get parentNoChildren => 'अभी तक कोई बच्चा जुड़ा नहीं है';

  @override
  String get deviceDefault => 'डिवाइस डिफ़ॉल्ट';

  @override
  String get report => 'रिपोर्ट';

  @override
  String get reportSavedOnDevice => 'रिपोर्ट इस डिवाइस पर सहेजी गई।';

  @override
  String get refreshStatus => 'स्थिति रीफ़्रेश करें';

  @override
  String get reportToday => 'आज';

  @override
  String get reportByGrade => 'कक्षा के अनुसार';

  @override
  String get scholarshipChooseStudent => 'जमा करने से पहले एक छात्र चुनें।';

  @override
  String get scholarshipAgreeTerms => 'कृपया नियम और शर्तों से सहमत हों';

  @override
  String get applyForScholarship => 'छात्रवृत्ति के लिए आवेदन करें';

  @override
  String get scholarshipSubmitted => 'आवेदन सफलतापूर्वक जमा हुआ!';

  @override
  String get uploadDocuments => 'दस्तावेज़ अपलोड करें';

  @override
  String get scholarshipApplication => 'छात्रवृत्ति आवेदन';

  @override
  String get scholarshipStatusTitle => 'छात्रवृत्ति स्थिति';

  @override
  String get scanDocument => 'दस्तावेज़ स्कैन करें';

  @override
  String get enrollmentHistory => 'नामांकन इतिहास';

  @override
  String get studentProfile => 'छात्र प्रोफ़ाइल';

  @override
  String get viewEnrollmentHistory => 'नामांकन इतिहास देखें';

  @override
  String get captureDocument => 'दस्तावेज़ कैप्चर करें';

  @override
  String get tenantUnsyncedTitle => 'इस डिवाइस पर बिना सिंक किया गया काम';

  @override
  String get tenantStayAndKeep => 'रुकें और इसे रखें';

  @override
  String get tenantDiscardAndSwitch => 'हटाएं और बदलें';

  @override
  String get attendanceSummaryTitle => 'उपस्थिति सारांश';

  @override
  String get attendanceSummaryNoRecords =>
      'इस अवधि में कोई उपस्थिति दर्ज नहीं की गई।';
}
