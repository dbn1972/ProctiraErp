// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Bengali Bangla (`bn`).
class AppLocalizationsBn extends AppLocalizations {
  AppLocalizationsBn([String locale = 'bn']) : super(locale);

  @override
  String get appTitle => 'ProctiraERP';

  @override
  String get home => 'হোম';

  @override
  String get attendance => 'উপস্থিতি';

  @override
  String get students => 'শিক্ষার্থী';

  @override
  String get institutions => 'প্রতিষ্ঠান';

  @override
  String get notifications => 'বিজ্ঞপ্তি';

  @override
  String get reports => 'প্রতিবেদন';

  @override
  String get assessments => 'মূল্যায়ন';

  @override
  String get examinations => 'পরীক্ষা';

  @override
  String get scholarships => 'বৃত্তি';

  @override
  String get healthRecords => 'স্বাস্থ্য রেকর্ড';

  @override
  String get profile => 'প্রোফাইল';

  @override
  String get settings => 'সেটিংস';

  @override
  String get login => 'লগইন';

  @override
  String get logout => 'লগআউট';

  @override
  String get loading => 'লোড হচ্ছে…';

  @override
  String get retry => 'পুনরায় চেষ্টা';

  @override
  String get error => 'কিছু ভুল হয়েছে';

  @override
  String get noData => 'কোনো তথ্য নেই';

  @override
  String get save => 'সংরক্ষণ';

  @override
  String get cancel => 'বাতিল';

  @override
  String get submit => 'জমা দিন';

  @override
  String get language => 'ভাষা';

  @override
  String get theme => 'থিম';

  @override
  String get lightTheme => 'লাইট';

  @override
  String get darkTheme => 'ডার্ক';

  @override
  String get systemTheme => 'সিস্টেম';

  @override
  String get notificationPreferences => 'বিজ্ঞপ্তি পছন্দ';

  @override
  String get offline => 'অফলাইন';

  @override
  String get syncing => 'সিঙ্ক হচ্ছে…';

  @override
  String get syncComplete => 'সিঙ্ক সম্পন্ন';

  @override
  String get conflictDetected => 'দ্বন্দ্ব সনাক্ত';

  @override
  String get keepLocal => 'স্থানীয় রাখুন';

  @override
  String get keepServer => 'সার্ভার রাখুন';

  @override
  String get upcoming => 'আসন্ন';

  @override
  String get results => 'ফলাফল';

  @override
  String get apply => 'আবেদন';

  @override
  String get status => 'অবস্থা';

  @override
  String get pending => 'মুলতুবি';

  @override
  String get approved => 'অনুমোদিত';

  @override
  String get rejected => 'প্রত্যাখ্যাত';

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
  String get confirm => 'নিশ্চিত করুন';

  @override
  String get tryAgain => 'আবার চেষ্টা করুন';

  @override
  String get conflictLocal => 'স্থানীয়';

  @override
  String get conflictServer => 'সার্ভার';

  @override
  String filterAllOf(String label) {
    return 'সব $label';
  }

  @override
  String get attendanceSelectClassFirst =>
      'আগে একটি ক্লাস বেছে নিন এবং শিক্ষাবর্ষের সময়কাল লিখুন।';

  @override
  String attendanceMarked(String name, String status) {
    return '$name-কে $status হিসেবে চিহ্নিত করা হয়েছে';
  }

  @override
  String attendanceCommentFor(String name) {
    return '$name-এর জন্য মন্তব্য';
  }

  @override
  String get attendanceMarkAllPresentTitle => 'সবাইকে উপস্থিত চিহ্নিত করবেন?';

  @override
  String get attendanceAllPresent => 'সবাই উপস্থিত';

  @override
  String get unlock => 'আনলক করুন';

  @override
  String get signOut => 'সাইন আউট করুন';

  @override
  String get signIn => 'সাইন ইন করুন';

  @override
  String get loginFailed =>
      'সাইন ইন করা যায়নি। নেটওয়ার্ক দেখে আবার চেষ্টা করুন।';

  @override
  String get loginBiometricNeedsPassword =>
      'বায়োমেট্রিক ব্যবহারের আগে একবার পাসওয়ার্ড দিয়ে সাইন ইন করুন।';

  @override
  String get unlockWithFingerprint => 'আঙুলের ছাপ দিয়ে আনলক করুন';

  @override
  String get examInstructions => 'নির্দেশাবলী';

  @override
  String get examinationResultsTitle => 'পরীক্ষার ফলাফল';

  @override
  String get homeGreeting => 'নমস্কার 👋';

  @override
  String get homeQuickActions => 'দ্রুত কাজ';

  @override
  String get homeServices => 'পরিষেবা';

  @override
  String get institution => 'প্রতিষ্ঠান';

  @override
  String get statusActive => 'সক্রিয়';

  @override
  String get institutionsNoneCached => 'কোনো প্রতিষ্ঠান সংরক্ষিত নেই।';

  @override
  String get pullToFetchLatest => 'সর্বশেষ তথ্য পেতে নিচে টানুন।';

  @override
  String get savePreferences => 'পছন্দ সংরক্ষণ করুন';

  @override
  String get preferencesSaveFailed => 'এই ডিভাইসে পছন্দ সংরক্ষণ করা যায়নি।';

  @override
  String get parentSelectChildFirst => 'আগে একটি যুক্ত সন্তান বেছে নিন';

  @override
  String get parentPortal => 'অভিভাবক পোর্টাল';

  @override
  String get parentSchoolConnection => 'আপনার স্কুল সংযোগ';

  @override
  String get parentChild => 'সন্তান';

  @override
  String get parentNoChildren => 'এখনও কোনো সন্তান যুক্ত হয়নি';

  @override
  String get deviceDefault => 'ডিভাইসের ডিফল্ট';

  @override
  String get report => 'রিপোর্ট';

  @override
  String get reportSavedOnDevice => 'রিপোর্ট এই ডিভাইসে সংরক্ষিত হয়েছে।';

  @override
  String get refreshStatus => 'অবস্থা রিফ্রেশ করুন';

  @override
  String get reportToday => 'আজ';

  @override
  String get reportByGrade => 'শ্রেণি অনুযায়ী';

  @override
  String get scholarshipChooseStudent =>
      'জমা দেওয়ার আগে একজন শিক্ষার্থী বেছে নিন।';

  @override
  String get scholarshipAgreeTerms => 'অনুগ্রহ করে শর্তাবলিতে সম্মত হন';

  @override
  String get applyForScholarship => 'বৃত্তির জন্য আবেদন করুন';

  @override
  String get scholarshipSubmitted => 'আবেদন সফলভাবে জমা হয়েছে!';

  @override
  String get uploadDocuments => 'নথি আপলোড করুন';

  @override
  String get scholarshipApplication => 'বৃত্তির আবেদন';

  @override
  String get scholarshipStatusTitle => 'বৃত্তির অবস্থা';

  @override
  String get scanDocument => 'নথি স্ক্যান করুন';

  @override
  String get enrollmentHistory => 'ভর্তির ইতিহাস';

  @override
  String get studentProfile => 'শিক্ষার্থীর প্রোফাইল';

  @override
  String get viewEnrollmentHistory => 'ভর্তির ইতিহাস দেখুন';

  @override
  String get captureDocument => 'নথির ছবি তুলুন';

  @override
  String get tenantUnsyncedTitle => 'এই ডিভাইসে সিঙ্ক না হওয়া কাজ';

  @override
  String get tenantStayAndKeep => 'থাকুন এবং এটি রাখুন';

  @override
  String get tenantDiscardAndSwitch => 'বাতিল করে বদলান';

  @override
  String get attendanceSummaryTitle => 'উপস্থিতির সারাংশ';

  @override
  String get attendanceSummaryNoRecords =>
      'এই সময়কালে কোনো উপস্থিতি নথিভুক্ত হয়নি।';
}
