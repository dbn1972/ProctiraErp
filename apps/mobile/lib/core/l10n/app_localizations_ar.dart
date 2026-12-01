// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Arabic (`ar`).
class AppLocalizationsAr extends AppLocalizations {
  AppLocalizationsAr([String locale = 'ar']) : super(locale);

  @override
  String get appTitle => 'ProctiraERP';

  @override
  String get home => 'الرئيسية';

  @override
  String get attendance => 'الحضور';

  @override
  String get students => 'الطلاب';

  @override
  String get institutions => 'المؤسسات';

  @override
  String get notifications => 'الإشعارات';

  @override
  String get reports => 'التقارير';

  @override
  String get assessments => 'التقييمات';

  @override
  String get examinations => 'الامتحانات';

  @override
  String get scholarships => 'المنح الدراسية';

  @override
  String get healthRecords => 'السجلات الصحية';

  @override
  String get profile => 'الملف الشخصي';

  @override
  String get settings => 'الإعدادات';

  @override
  String get login => 'تسجيل الدخول';

  @override
  String get logout => 'تسجيل الخروج';

  @override
  String get loading => 'جاري التحميل…';

  @override
  String get retry => 'إعادة المحاولة';

  @override
  String get error => 'حدث خطأ ما';

  @override
  String get noData => 'لا توجد بيانات';

  @override
  String get save => 'حفظ';

  @override
  String get cancel => 'إلغاء';

  @override
  String get submit => 'إرسال';

  @override
  String get language => 'اللغة';

  @override
  String get theme => 'المظهر';

  @override
  String get lightTheme => 'فاتح';

  @override
  String get darkTheme => 'داكن';

  @override
  String get systemTheme => 'النظام';

  @override
  String get notificationPreferences => 'تفضيلات الإشعارات';

  @override
  String get offline => 'غير متصل';

  @override
  String get syncing => 'جاري المزامنة…';

  @override
  String get syncComplete => 'اكتملت المزامنة';

  @override
  String get conflictDetected => 'تم اكتشاف تعارض';

  @override
  String get keepLocal => 'الاحتفاظ بالمحلي';

  @override
  String get keepServer => 'الاحتفاظ بالخادم';

  @override
  String get upcoming => 'القادمة';

  @override
  String get results => 'النتائج';

  @override
  String get apply => 'تقديم';

  @override
  String get status => 'الحالة';

  @override
  String get pending => 'قيد الانتظار';

  @override
  String get approved => 'مقبول';

  @override
  String get rejected => 'مرفوض';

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
  String get confirm => 'تأكيد';

  @override
  String get tryAgain => 'حاول مرة أخرى';

  @override
  String get conflictLocal => 'محلي';

  @override
  String get conflictServer => 'الخادم';

  @override
  String filterAllOf(String label) {
    return 'كل $label';
  }

  @override
  String get attendanceSelectClassFirst =>
      'اختر صفًا وأدخل الفترة الدراسية أولًا.';

  @override
  String attendanceMarked(String name, String status) {
    return 'تم تسجيل $name بحالة $status';
  }

  @override
  String attendanceCommentFor(String name) {
    return 'تعليق على $name';
  }

  @override
  String get attendanceMarkAllPresentTitle => 'تسجيل الجميع حاضرين؟';

  @override
  String get attendanceAllPresent => 'الجميع حاضرون';

  @override
  String get unlock => 'فتح القفل';

  @override
  String get signOut => 'تسجيل الخروج';

  @override
  String get signIn => 'تسجيل الدخول';

  @override
  String get loginFailed =>
      'تعذّر تسجيل الدخول. تحقق من الشبكة وحاول مرة أخرى.';

  @override
  String get loginBiometricNeedsPassword =>
      'سجّل الدخول بكلمة المرور مرة واحدة قبل استخدام القياسات الحيوية.';

  @override
  String get unlockWithFingerprint => 'فتح القفل بالبصمة';

  @override
  String get examInstructions => 'التعليمات';

  @override
  String get examinationResultsTitle => 'نتائج الامتحانات';

  @override
  String get homeGreeting => 'مرحبًا 👋';

  @override
  String get homeQuickActions => 'إجراءات سريعة';

  @override
  String get homeServices => 'الخدمات';

  @override
  String get institution => 'المؤسسة';

  @override
  String get statusActive => 'نشط';

  @override
  String get institutionsNoneCached => 'لا توجد مؤسسات محفوظة.';

  @override
  String get pullToFetchLatest => 'اسحب للأسفل لجلب أحدث البيانات.';

  @override
  String get savePreferences => 'حفظ التفضيلات';

  @override
  String get preferencesSaveFailed => 'تعذّر حفظ التفضيلات على هذا الجهاز.';

  @override
  String get parentSelectChildFirst => 'اختر طفلًا مرتبطًا أولًا';

  @override
  String get parentPortal => 'بوابة ولي الأمر';

  @override
  String get parentSchoolConnection => 'ارتباطك بالمدرسة';

  @override
  String get parentChild => 'الطفل';

  @override
  String get parentNoChildren => 'لم يُربط أي طفل بعد';

  @override
  String get deviceDefault => 'الإعداد الافتراضي للجهاز';

  @override
  String get report => 'التقرير';

  @override
  String get reportSavedOnDevice => 'تم حفظ التقرير على هذا الجهاز.';

  @override
  String get refreshStatus => 'تحديث الحالة';

  @override
  String get reportToday => 'اليوم';

  @override
  String get reportByGrade => 'حسب الصف';

  @override
  String get scholarshipChooseStudent => 'اختر طالبًا قبل الإرسال.';

  @override
  String get scholarshipAgreeTerms => 'يرجى الموافقة على الشروط والأحكام';

  @override
  String get applyForScholarship => 'التقدّم للمنحة';

  @override
  String get scholarshipSubmitted => 'تم إرسال الطلب بنجاح!';

  @override
  String get uploadDocuments => 'رفع المستندات';

  @override
  String get scholarshipApplication => 'طلب المنحة';

  @override
  String get scholarshipStatusTitle => 'حالة المنحة';

  @override
  String get scanDocument => 'مسح المستند ضوئيًا';

  @override
  String get enrollmentHistory => 'سجل التسجيل';

  @override
  String get studentProfile => 'ملف الطالب';

  @override
  String get viewEnrollmentHistory => 'عرض سجل التسجيل';

  @override
  String get captureDocument => 'التقاط المستند';

  @override
  String get tenantUnsyncedTitle => 'عمل غير متزامن على هذا الجهاز';

  @override
  String get tenantStayAndKeep => 'البقاء والاحتفاظ به';

  @override
  String get tenantDiscardAndSwitch => 'تجاهل والتبديل';

  @override
  String get attendanceSummaryTitle => 'ملخص الحضور';

  @override
  String get attendanceSummaryNoRecords => 'لم يُسجَّل أي حضور في هذه الفترة.';
}
