// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Gujarati (`gu`).
class AppLocalizationsGu extends AppLocalizations {
  AppLocalizationsGu([String locale = 'gu']) : super(locale);

  @override
  String get appTitle => 'ProctiraERP';

  @override
  String get home => 'હોમ';

  @override
  String get attendance => 'હાજરી';

  @override
  String get students => 'વિદ્યાર્થીઓ';

  @override
  String get institutions => 'સંસ્થાઓ';

  @override
  String get notifications => 'સૂચનાઓ';

  @override
  String get reports => 'અહેવાલ';

  @override
  String get assessments => 'મૂલ્યાંકન';

  @override
  String get examinations => 'પરીક્ષા';

  @override
  String get scholarships => 'શિષ્યવૃત્તિ';

  @override
  String get healthRecords => 'આરોગ્ય રેકોર્ડ';

  @override
  String get profile => 'પ્રોફાઇલ';

  @override
  String get settings => 'સેટિંગ્સ';

  @override
  String get login => 'લૉગિન';

  @override
  String get logout => 'લૉગઆઉટ';

  @override
  String get loading => 'લોડ થઈ રહ્યું છે…';

  @override
  String get retry => 'ફરી પ્રયાસ';

  @override
  String get error => 'કંઈક ખોટું થયું';

  @override
  String get noData => 'કોઈ ડેટા ઉપલબ્ધ નથી';

  @override
  String get save => 'સાચવો';

  @override
  String get cancel => 'રદ કરો';

  @override
  String get submit => 'સબમિટ';

  @override
  String get language => 'ભાષા';

  @override
  String get theme => 'થીમ';

  @override
  String get lightTheme => 'લાઇટ';

  @override
  String get darkTheme => 'ડાર્ક';

  @override
  String get systemTheme => 'સિસ્ટમ';

  @override
  String get notificationPreferences => 'સૂચના પસંદગીઓ';

  @override
  String get offline => 'ઑફલાઇન';

  @override
  String get syncing => 'સિંક થઈ રહ્યું છે…';

  @override
  String get syncComplete => 'સિંક પૂર્ણ';

  @override
  String get conflictDetected => 'વિરોધ મળ્યો';

  @override
  String get keepLocal => 'સ્થાનિક રાખો';

  @override
  String get keepServer => 'સર્વર રાખો';

  @override
  String get upcoming => 'આગામી';

  @override
  String get results => 'પરિણામ';

  @override
  String get apply => 'અરજી';

  @override
  String get status => 'સ્થિતિ';

  @override
  String get pending => 'બાકી';

  @override
  String get approved => 'મંજૂર';

  @override
  String get rejected => 'નકારેલ';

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
  String get confirm => 'પુષ્ટિ કરો';

  @override
  String get tryAgain => 'ફરી પ્રયાસ કરો';

  @override
  String get conflictLocal => 'સ્થાનિક';

  @override
  String get conflictServer => 'સર્વર';

  @override
  String filterAllOf(String label) {
    return 'બધા $label';
  }

  @override
  String get attendanceSelectClassFirst =>
      'પહેલાં વર્ગ પસંદ કરો અને શૈક્ષણિક સમયગાળો દાખલ કરો.';

  @override
  String attendanceMarked(String name, String status) {
    return '$nameને $status તરીકે ચિહ્નિત કર્યા';
  }

  @override
  String attendanceCommentFor(String name) {
    return '$name માટે ટિપ્પણી';
  }

  @override
  String get attendanceMarkAllPresentTitle => 'બધાને હાજર ચિહ્નિત કરવા છે?';

  @override
  String get attendanceAllPresent => 'બધા હાજર';

  @override
  String get unlock => 'અનલૉક કરો';

  @override
  String get signOut => 'સાઇન આઉટ કરો';

  @override
  String get signIn => 'સાઇન ઇન કરો';

  @override
  String get loginFailed =>
      'સાઇન ઇન થઈ શક્યું નહીં. નેટવર્ક તપાસો અને ફરી પ્રયાસ કરો.';

  @override
  String get loginBiometricNeedsPassword =>
      'બાયોમેટ્રિક્સ વાપરતા પહેલાં એક વાર પાસવર્ડથી સાઇન ઇન કરો.';

  @override
  String get unlockWithFingerprint => 'ફિંગરપ્રિન્ટથી અનલૉક કરો';

  @override
  String get examInstructions => 'સૂચનાઓ';

  @override
  String get examinationResultsTitle => 'પરીક્ષા પરિણામ';

  @override
  String get homeGreeting => 'નમસ્કાર 👋';

  @override
  String get homeQuickActions => 'ઝડપી ક્રિયાઓ';

  @override
  String get homeServices => 'સેવાઓ';

  @override
  String get institution => 'સંસ્થા';

  @override
  String get statusActive => 'સક્રિય';

  @override
  String get institutionsNoneCached => 'કોઈ સંસ્થા સાચવેલી નથી.';

  @override
  String get pullToFetchLatest => 'તાજો ડેટા મેળવવા નીચે ખેંચો.';

  @override
  String get savePreferences => 'પસંદગીઓ સાચવો';

  @override
  String get preferencesSaveFailed => 'આ ઉપકરણ પર પસંદગીઓ સાચવી શકાઈ નહીં.';

  @override
  String get parentSelectChildFirst => 'પહેલાં જોડાયેલું બાળક પસંદ કરો';

  @override
  String get parentPortal => 'વાલી પોર્ટલ';

  @override
  String get parentSchoolConnection => 'તમારું શાળા જોડાણ';

  @override
  String get parentChild => 'બાળક';

  @override
  String get parentNoChildren => 'હજી કોઈ બાળક જોડાયેલું નથી';

  @override
  String get deviceDefault => 'ઉપકરણ ડિફૉલ્ટ';

  @override
  String get report => 'રિપોર્ટ';

  @override
  String get reportSavedOnDevice => 'રિપોર્ટ આ ઉપકરણ પર સાચવાયો.';

  @override
  String get refreshStatus => 'સ્થિતિ રિફ્રેશ કરો';

  @override
  String get reportToday => 'આજે';

  @override
  String get reportByGrade => 'ધોરણ પ્રમાણે';

  @override
  String get scholarshipChooseStudent =>
      'સબમિટ કરતાં પહેલાં વિદ્યાર્થી પસંદ કરો.';

  @override
  String get scholarshipAgreeTerms => 'કૃપા કરીને નિયમો અને શરતો સાથે સંમત થાઓ';

  @override
  String get applyForScholarship => 'શિષ્યવૃત્તિ માટે અરજી કરો';

  @override
  String get scholarshipSubmitted => 'અરજી સફળતાપૂર્વક સબમિટ થઈ!';

  @override
  String get uploadDocuments => 'દસ્તાવેજો અપલોડ કરો';

  @override
  String get scholarshipApplication => 'શિષ્યવૃત્તિ અરજી';

  @override
  String get scholarshipStatusTitle => 'શિષ્યવૃત્તિ સ્થિતિ';

  @override
  String get scanDocument => 'દસ્તાવેજ સ્કેન કરો';

  @override
  String get enrollmentHistory => 'પ્રવેશ ઇતિહાસ';

  @override
  String get studentProfile => 'વિદ્યાર્થી પ્રોફાઇલ';

  @override
  String get viewEnrollmentHistory => 'પ્રવેશ ઇતિહાસ જુઓ';

  @override
  String get captureDocument => 'દસ્તાવેજ કેપ્ચર કરો';

  @override
  String get tenantUnsyncedTitle => 'આ ઉપકરણ પર સિંક ન થયેલું કામ';

  @override
  String get tenantStayAndKeep => 'રહો અને તેને રાખો';

  @override
  String get tenantDiscardAndSwitch => 'રદ કરો અને બદલો';

  @override
  String get attendanceSummaryTitle => 'હાજરી સારાંશ';

  @override
  String get attendanceSummaryNoRecords => 'આ સમયગાળામાં કોઈ હાજરી નોંધાઈ નથી.';
}
