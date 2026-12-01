// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Telugu (`te`).
class AppLocalizationsTe extends AppLocalizations {
  AppLocalizationsTe([String locale = 'te']) : super(locale);

  @override
  String get appTitle => 'ProctiraERP';

  @override
  String get home => 'హోమ్';

  @override
  String get attendance => 'హాజరు';

  @override
  String get students => 'విద్యార్థులు';

  @override
  String get institutions => 'సంస్థలు';

  @override
  String get notifications => 'నోటిఫికేషన్లు';

  @override
  String get reports => 'నివేదికలు';

  @override
  String get assessments => 'అంచనాలు';

  @override
  String get examinations => 'పరీక్షలు';

  @override
  String get scholarships => 'స్కాలర్‌షిప్‌లు';

  @override
  String get healthRecords => 'ఆరోగ్య రికార్డులు';

  @override
  String get profile => 'ప్రొఫైల్';

  @override
  String get settings => 'సెట్టింగ్‌లు';

  @override
  String get login => 'లాగిన్';

  @override
  String get logout => 'లాగౌట్';

  @override
  String get loading => 'లోడ్ అవుతోంది…';

  @override
  String get retry => 'మళ్ళీ ప్రయత్నించు';

  @override
  String get error => 'ఏదో తప్పు జరిగింది';

  @override
  String get noData => 'డేటా అందుబాటులో లేదు';

  @override
  String get save => 'సేవ్';

  @override
  String get cancel => 'రద్దు';

  @override
  String get submit => 'సమర్పించు';

  @override
  String get language => 'భాష';

  @override
  String get theme => 'థీమ్';

  @override
  String get lightTheme => 'లైట్';

  @override
  String get darkTheme => 'డార్క్';

  @override
  String get systemTheme => 'సిస్టమ్';

  @override
  String get notificationPreferences => 'నోటిఫికేషన్ ప్రాధాన్యతలు';

  @override
  String get offline => 'ఆఫ్‌లైన్';

  @override
  String get syncing => 'సింక్ అవుతోంది…';

  @override
  String get syncComplete => 'సింక్ పూర్తయింది';

  @override
  String get conflictDetected => 'వైరుధ్యం గుర్తించబడింది';

  @override
  String get keepLocal => 'స్థానికం ఉంచు';

  @override
  String get keepServer => 'సర్వర్ ఉంచు';

  @override
  String get upcoming => 'రాబోయే';

  @override
  String get results => 'ఫలితాలు';

  @override
  String get apply => 'దరఖాస్తు';

  @override
  String get status => 'స్థితి';

  @override
  String get pending => 'పెండింగ్';

  @override
  String get approved => 'ఆమోదించబడింది';

  @override
  String get rejected => 'తిరస్కరించబడింది';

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
  String get confirm => 'నిర్ధారించు';

  @override
  String get tryAgain => 'మళ్లీ ప్రయత్నించండి';

  @override
  String get conflictLocal => 'స్థానిక';

  @override
  String get conflictServer => 'సర్వర్';

  @override
  String filterAllOf(String label) {
    return 'అన్ని $label';
  }

  @override
  String get attendanceSelectClassFirst =>
      'ముందుగా ఒక తరగతిని ఎంచుకుని విద్యా కాలాన్ని నమోదు చేయండి.';

  @override
  String attendanceMarked(String name, String status) {
    return '$nameను $statusగా గుర్తించారు';
  }

  @override
  String attendanceCommentFor(String name) {
    return '$name కోసం వ్యాఖ్య';
  }

  @override
  String get attendanceMarkAllPresentTitle => 'అందరినీ హాజరుగా గుర్తించాలా?';

  @override
  String get attendanceAllPresent => 'అందరూ హాజరు';

  @override
  String get unlock => 'అన్‌లాక్ చేయండి';

  @override
  String get signOut => 'సైన్ అవుట్ చేయండి';

  @override
  String get signIn => 'సైన్ ఇన్ చేయండి';

  @override
  String get loginFailed =>
      'సైన్ ఇన్ చేయడం సాధ్యం కాలేదు. నెట్‌వర్క్‌ను తనిఖీ చేసి మళ్లీ ప్రయత్నించండి.';

  @override
  String get loginBiometricNeedsPassword =>
      'బయోమెట్రిక్స్ వాడే ముందు ఒకసారి పాస్‌వర్డ్‌తో సైన్ ఇన్ చేయండి.';

  @override
  String get unlockWithFingerprint => 'వేలిముద్రతో అన్‌లాక్ చేయండి';

  @override
  String get examInstructions => 'సూచనలు';

  @override
  String get examinationResultsTitle => 'పరీక్ష ఫలితాలు';

  @override
  String get homeGreeting => 'నమస్కారం 👋';

  @override
  String get homeQuickActions => 'త్వరిత చర్యలు';

  @override
  String get homeServices => 'సేవలు';

  @override
  String get institution => 'సంస్థ';

  @override
  String get statusActive => 'సక్రియం';

  @override
  String get institutionsNoneCached => 'సేవ్ చేసిన సంస్థలు లేవు.';

  @override
  String get pullToFetchLatest => 'తాజా డేటా కోసం కిందకు లాగండి.';

  @override
  String get savePreferences => 'ప్రాధాన్యతలను సేవ్ చేయండి';

  @override
  String get preferencesSaveFailed =>
      'ఈ పరికరంలో ప్రాధాన్యతలను సేవ్ చేయలేకపోయాము.';

  @override
  String get parentSelectChildFirst =>
      'ముందుగా లింక్ చేసిన పిల్లవాడిని ఎంచుకోండి';

  @override
  String get parentPortal => 'తల్లిదండ్రుల పోర్టల్';

  @override
  String get parentSchoolConnection => 'మీ పాఠశాల అనుసంధానం';

  @override
  String get parentChild => 'పిల్లవాడు';

  @override
  String get parentNoChildren => 'ఇంకా పిల్లలెవరూ లింక్ కాలేదు';

  @override
  String get deviceDefault => 'పరికర డిఫాల్ట్';

  @override
  String get report => 'నివేదిక';

  @override
  String get reportSavedOnDevice => 'నివేదిక ఈ పరికరంలో సేవ్ అయింది.';

  @override
  String get refreshStatus => 'స్థితిని రిఫ్రెష్ చేయండి';

  @override
  String get reportToday => 'ఈ రోజు';

  @override
  String get reportByGrade => 'తరగతి వారీగా';

  @override
  String get scholarshipChooseStudent =>
      'సమర్పించే ముందు ఒక విద్యార్థిని ఎంచుకోండి.';

  @override
  String get scholarshipAgreeTerms =>
      'దయచేసి నిబంధనలు మరియు షరతులకు అంగీకరించండి';

  @override
  String get applyForScholarship => 'స్కాలర్‌షిప్ కోసం దరఖాస్తు చేయండి';

  @override
  String get scholarshipSubmitted => 'దరఖాస్తు విజయవంతంగా సమర్పించబడింది!';

  @override
  String get uploadDocuments => 'పత్రాలను అప్‌లోడ్ చేయండి';

  @override
  String get scholarshipApplication => 'స్కాలర్‌షిప్ దరఖాస్తు';

  @override
  String get scholarshipStatusTitle => 'స్కాలర్‌షిప్ స్థితి';

  @override
  String get scanDocument => 'పత్రాన్ని స్కాన్ చేయండి';

  @override
  String get enrollmentHistory => 'నమోదు చరిత్ర';

  @override
  String get studentProfile => 'విద్యార్థి ప్రొఫైల్';

  @override
  String get viewEnrollmentHistory => 'నమోదు చరిత్రను చూడండి';

  @override
  String get captureDocument => 'పత్రాన్ని క్యాప్చర్ చేయండి';

  @override
  String get tenantUnsyncedTitle => 'ఈ పరికరంలో సింక్ కాని పని';

  @override
  String get tenantStayAndKeep => 'ఉండి దాన్ని ఉంచండి';

  @override
  String get tenantDiscardAndSwitch => 'విస్మరించి మారండి';

  @override
  String get attendanceSummaryTitle => 'హాజరు సారాంశం';

  @override
  String get attendanceSummaryNoRecords => 'ఈ కాలంలో హాజరు ఏదీ నమోదు కాలేదు.';
}
