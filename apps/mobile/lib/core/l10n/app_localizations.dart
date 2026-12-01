import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:intl/intl.dart' as intl;

import 'app_localizations_ar.dart';
import 'app_localizations_bn.dart';
import 'app_localizations_en.dart';
import 'app_localizations_gu.dart';
import 'app_localizations_hi.dart';
import 'app_localizations_kn.dart';
import 'app_localizations_mr.dart';
import 'app_localizations_ta.dart';
import 'app_localizations_te.dart';

// ignore_for_file: type=lint

/// Callers can lookup localized strings with an instance of AppLocalizations
/// returned by `AppLocalizations.of(context)`.
///
/// Applications need to include `AppLocalizations.delegate()` in their app's
/// `localizationDelegates` list, and the locales they support in the app's
/// `supportedLocales` list. For example:
///
/// ```dart
/// import 'l10n/app_localizations.dart';
///
/// return MaterialApp(
///   localizationsDelegates: AppLocalizations.localizationsDelegates,
///   supportedLocales: AppLocalizations.supportedLocales,
///   home: MyApplicationHome(),
/// );
/// ```
///
/// ## Update pubspec.yaml
///
/// Please make sure to update your pubspec.yaml to include the following
/// packages:
///
/// ```yaml
/// dependencies:
///   # Internationalization support.
///   flutter_localizations:
///     sdk: flutter
///   intl: any # Use the pinned version from flutter_localizations
///
///   # Rest of dependencies
/// ```
///
/// ## iOS Applications
///
/// iOS applications define key application metadata, including supported
/// locales, in an Info.plist file that is built into the application bundle.
/// To configure the locales supported by your app, you’ll need to edit this
/// file.
///
/// First, open your project’s ios/Runner.xcworkspace Xcode workspace file.
/// Then, in the Project Navigator, open the Info.plist file under the Runner
/// project’s Runner folder.
///
/// Next, select the Information Property List item, select Add Item from the
/// Editor menu, then select Localizations from the pop-up menu.
///
/// Select and expand the newly-created Localizations item then, for each
/// locale your application supports, add a new item and select the locale
/// you wish to add from the pop-up menu in the Value field. This list should
/// be consistent with the languages listed in the AppLocalizations.supportedLocales
/// property.
abstract class AppLocalizations {
  AppLocalizations(String locale)
    : localeName = intl.Intl.canonicalizedLocale(locale.toString());

  final String localeName;

  static AppLocalizations of(BuildContext context) {
    return Localizations.of<AppLocalizations>(context, AppLocalizations)!;
  }

  static const LocalizationsDelegate<AppLocalizations> delegate =
      _AppLocalizationsDelegate();

  /// A list of this localizations delegate along with the default localizations
  /// delegates.
  ///
  /// Returns a list of localizations delegates containing this delegate along with
  /// GlobalMaterialLocalizations.delegate, GlobalCupertinoLocalizations.delegate,
  /// and GlobalWidgetsLocalizations.delegate.
  ///
  /// Additional delegates can be added by appending to this list in
  /// MaterialApp. This list does not have to be used at all if a custom list
  /// of delegates is preferred or required.
  static const List<LocalizationsDelegate<dynamic>> localizationsDelegates =
      <LocalizationsDelegate<dynamic>>[
        delegate,
        GlobalMaterialLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
      ];

  /// A list of this localizations delegate's supported locales.
  static const List<Locale> supportedLocales = <Locale>[
    Locale('en'),
    Locale('hi'),
    Locale('ta'),
    Locale('te'),
    Locale('mr'),
    Locale('bn'),
    Locale('gu'),
    Locale('kn'),
    Locale('ar'),
  ];

  /// No description provided for @appTitle.
  ///
  /// In en, this message translates to:
  /// **'ProctiraERP'**
  String get appTitle;

  /// No description provided for @home.
  ///
  /// In en, this message translates to:
  /// **'Home'**
  String get home;

  /// No description provided for @attendance.
  ///
  /// In en, this message translates to:
  /// **'Attendance'**
  String get attendance;

  /// No description provided for @students.
  ///
  /// In en, this message translates to:
  /// **'Students'**
  String get students;

  /// No description provided for @institutions.
  ///
  /// In en, this message translates to:
  /// **'Institutions'**
  String get institutions;

  /// No description provided for @notifications.
  ///
  /// In en, this message translates to:
  /// **'Notifications'**
  String get notifications;

  /// No description provided for @reports.
  ///
  /// In en, this message translates to:
  /// **'Reports'**
  String get reports;

  /// No description provided for @assessments.
  ///
  /// In en, this message translates to:
  /// **'Assessments'**
  String get assessments;

  /// No description provided for @examinations.
  ///
  /// In en, this message translates to:
  /// **'Examinations'**
  String get examinations;

  /// No description provided for @scholarships.
  ///
  /// In en, this message translates to:
  /// **'Scholarships'**
  String get scholarships;

  /// No description provided for @healthRecords.
  ///
  /// In en, this message translates to:
  /// **'Health Records'**
  String get healthRecords;

  /// No description provided for @profile.
  ///
  /// In en, this message translates to:
  /// **'Profile'**
  String get profile;

  /// No description provided for @settings.
  ///
  /// In en, this message translates to:
  /// **'Settings'**
  String get settings;

  /// No description provided for @login.
  ///
  /// In en, this message translates to:
  /// **'Login'**
  String get login;

  /// No description provided for @logout.
  ///
  /// In en, this message translates to:
  /// **'Logout'**
  String get logout;

  /// No description provided for @loading.
  ///
  /// In en, this message translates to:
  /// **'Loading…'**
  String get loading;

  /// No description provided for @retry.
  ///
  /// In en, this message translates to:
  /// **'Retry'**
  String get retry;

  /// No description provided for @error.
  ///
  /// In en, this message translates to:
  /// **'Something went wrong'**
  String get error;

  /// No description provided for @noData.
  ///
  /// In en, this message translates to:
  /// **'No data available'**
  String get noData;

  /// No description provided for @save.
  ///
  /// In en, this message translates to:
  /// **'Save'**
  String get save;

  /// No description provided for @cancel.
  ///
  /// In en, this message translates to:
  /// **'Cancel'**
  String get cancel;

  /// No description provided for @submit.
  ///
  /// In en, this message translates to:
  /// **'Submit'**
  String get submit;

  /// No description provided for @language.
  ///
  /// In en, this message translates to:
  /// **'Language'**
  String get language;

  /// No description provided for @theme.
  ///
  /// In en, this message translates to:
  /// **'Theme'**
  String get theme;

  /// No description provided for @lightTheme.
  ///
  /// In en, this message translates to:
  /// **'Light'**
  String get lightTheme;

  /// No description provided for @darkTheme.
  ///
  /// In en, this message translates to:
  /// **'Dark'**
  String get darkTheme;

  /// No description provided for @systemTheme.
  ///
  /// In en, this message translates to:
  /// **'System'**
  String get systemTheme;

  /// No description provided for @notificationPreferences.
  ///
  /// In en, this message translates to:
  /// **'Notification Preferences'**
  String get notificationPreferences;

  /// No description provided for @offline.
  ///
  /// In en, this message translates to:
  /// **'Offline'**
  String get offline;

  /// No description provided for @syncing.
  ///
  /// In en, this message translates to:
  /// **'Syncing…'**
  String get syncing;

  /// No description provided for @syncComplete.
  ///
  /// In en, this message translates to:
  /// **'Sync complete'**
  String get syncComplete;

  /// No description provided for @conflictDetected.
  ///
  /// In en, this message translates to:
  /// **'Conflict detected'**
  String get conflictDetected;

  /// No description provided for @keepLocal.
  ///
  /// In en, this message translates to:
  /// **'Keep local'**
  String get keepLocal;

  /// No description provided for @keepServer.
  ///
  /// In en, this message translates to:
  /// **'Keep server'**
  String get keepServer;

  /// No description provided for @upcoming.
  ///
  /// In en, this message translates to:
  /// **'Upcoming'**
  String get upcoming;

  /// No description provided for @results.
  ///
  /// In en, this message translates to:
  /// **'Results'**
  String get results;

  /// No description provided for @apply.
  ///
  /// In en, this message translates to:
  /// **'Apply'**
  String get apply;

  /// No description provided for @status.
  ///
  /// In en, this message translates to:
  /// **'Status'**
  String get status;

  /// No description provided for @pending.
  ///
  /// In en, this message translates to:
  /// **'Pending'**
  String get pending;

  /// No description provided for @approved.
  ///
  /// In en, this message translates to:
  /// **'Approved'**
  String get approved;

  /// No description provided for @rejected.
  ///
  /// In en, this message translates to:
  /// **'Rejected'**
  String get rejected;

  /// Offline sync banner: number of queued changes (PRC-H011).
  ///
  /// In en, this message translates to:
  /// **'{count} change(s) waiting to sync'**
  String syncPendingCount(int count);

  /// Offline sync banner: number of changes the server rejected.
  ///
  /// In en, this message translates to:
  /// **'{count} change(s) not sent to the server'**
  String syncFailedCount(int count);

  /// Offline sync banner: number of changes in conflict.
  ///
  /// In en, this message translates to:
  /// **'{count} change(s) conflict with the server'**
  String syncConflictCount(int count);

  /// No description provided for @syncFailedHelp.
  ///
  /// In en, this message translates to:
  /// **'These changes are saved on this device only. Retry to send them.'**
  String get syncFailedHelp;

  /// No description provided for @syncConflictHelp.
  ///
  /// In en, this message translates to:
  /// **'Someone else changed these records. Choose which version to keep.'**
  String get syncConflictHelp;

  /// No description provided for @retrySync.
  ///
  /// In en, this message translates to:
  /// **'Retry sync'**
  String get retrySync;

  /// No description provided for @reviewConflicts.
  ///
  /// In en, this message translates to:
  /// **'Review conflicts'**
  String get reviewConflicts;

  /// No description provided for @syncStatusSynced.
  ///
  /// In en, this message translates to:
  /// **'Synced'**
  String get syncStatusSynced;

  /// No description provided for @syncStatusSavedOnDevice.
  ///
  /// In en, this message translates to:
  /// **'Saved on device, waiting to sync'**
  String get syncStatusSavedOnDevice;

  /// No description provided for @syncStatusFailed.
  ///
  /// In en, this message translates to:
  /// **'Not sent: sync failed'**
  String get syncStatusFailed;

  /// No description provided for @syncStatusConflict.
  ///
  /// In en, this message translates to:
  /// **'Conflict with server'**
  String get syncStatusConflict;

  /// No description provided for @notMarked.
  ///
  /// In en, this message translates to:
  /// **'Not marked'**
  String get notMarked;

  /// No description provided for @documentType.
  ///
  /// In en, this message translates to:
  /// **'Document type'**
  String get documentType;

  /// No description provided for @documentCategoryBirthCertificate.
  ///
  /// In en, this message translates to:
  /// **'Birth certificate'**
  String get documentCategoryBirthCertificate;

  /// No description provided for @documentCategoryTransferCertificate.
  ///
  /// In en, this message translates to:
  /// **'Transfer certificate'**
  String get documentCategoryTransferCertificate;

  /// No description provided for @documentCategoryPassport.
  ///
  /// In en, this message translates to:
  /// **'Passport'**
  String get documentCategoryPassport;

  /// No description provided for @documentCategoryNationalId.
  ///
  /// In en, this message translates to:
  /// **'National ID'**
  String get documentCategoryNationalId;

  /// No description provided for @documentCategoryMedical.
  ///
  /// In en, this message translates to:
  /// **'Medical record'**
  String get documentCategoryMedical;

  /// No description provided for @documentCategoryAddressProof.
  ///
  /// In en, this message translates to:
  /// **'Address proof'**
  String get documentCategoryAddressProof;

  /// No description provided for @documentCategoryPreviousMarksheet.
  ///
  /// In en, this message translates to:
  /// **'Previous marksheet'**
  String get documentCategoryPreviousMarksheet;

  /// No description provided for @documentCategoryOther.
  ///
  /// In en, this message translates to:
  /// **'Other'**
  String get documentCategoryOther;

  /// No description provided for @documentSaveAndUpload.
  ///
  /// In en, this message translates to:
  /// **'Save and upload'**
  String get documentSaveAndUpload;

  /// No description provided for @documentSaving.
  ///
  /// In en, this message translates to:
  /// **'Saving…'**
  String get documentSaving;

  /// No description provided for @documentUploadHelp.
  ///
  /// In en, this message translates to:
  /// **'The scan is saved on this device and uploads to the student record when you are online. If an upload fails it is listed under sync status with a Retry option.'**
  String get documentUploadHelp;

  /// No description provided for @documentSavedSnack.
  ///
  /// In en, this message translates to:
  /// **'Document saved on this device. It will upload when you are online.'**
  String get documentSavedSnack;

  /// No description provided for @documentStudentMissing.
  ///
  /// In en, this message translates to:
  /// **'This student is not available offline, so the document was not saved.'**
  String get documentStudentMissing;

  /// No description provided for @documentSaveFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not save the document'**
  String get documentSaveFailed;

  /// No description provided for @confirm.
  ///
  /// In en, this message translates to:
  /// **'Confirm'**
  String get confirm;

  /// No description provided for @tryAgain.
  ///
  /// In en, this message translates to:
  /// **'Try again'**
  String get tryAgain;

  /// No description provided for @conflictLocal.
  ///
  /// In en, this message translates to:
  /// **'Local'**
  String get conflictLocal;

  /// No description provided for @conflictServer.
  ///
  /// In en, this message translates to:
  /// **'Server'**
  String get conflictServer;

  /// No description provided for @filterAllOf.
  ///
  /// In en, this message translates to:
  /// **'All {label}s'**
  String filterAllOf(String label);

  /// No description provided for @attendanceSelectClassFirst.
  ///
  /// In en, this message translates to:
  /// **'Select a class and enter the academic period first.'**
  String get attendanceSelectClassFirst;

  /// No description provided for @attendanceMarked.
  ///
  /// In en, this message translates to:
  /// **'Marked {name} as {status}'**
  String attendanceMarked(String name, String status);

  /// No description provided for @attendanceCommentFor.
  ///
  /// In en, this message translates to:
  /// **'Comment for {name}'**
  String attendanceCommentFor(String name);

  /// No description provided for @attendanceMarkAllPresentTitle.
  ///
  /// In en, this message translates to:
  /// **'Mark all present?'**
  String get attendanceMarkAllPresentTitle;

  /// No description provided for @attendanceAllPresent.
  ///
  /// In en, this message translates to:
  /// **'All present'**
  String get attendanceAllPresent;

  /// No description provided for @unlock.
  ///
  /// In en, this message translates to:
  /// **'Unlock'**
  String get unlock;

  /// No description provided for @signOut.
  ///
  /// In en, this message translates to:
  /// **'Sign out'**
  String get signOut;

  /// No description provided for @signIn.
  ///
  /// In en, this message translates to:
  /// **'Sign in'**
  String get signIn;

  /// No description provided for @loginFailed.
  ///
  /// In en, this message translates to:
  /// **'Unable to sign in. Check network and try again.'**
  String get loginFailed;

  /// No description provided for @loginBiometricNeedsPassword.
  ///
  /// In en, this message translates to:
  /// **'Sign in with password once before using biometrics.'**
  String get loginBiometricNeedsPassword;

  /// No description provided for @unlockWithFingerprint.
  ///
  /// In en, this message translates to:
  /// **'Unlock with fingerprint'**
  String get unlockWithFingerprint;

  /// No description provided for @examInstructions.
  ///
  /// In en, this message translates to:
  /// **'Instructions'**
  String get examInstructions;

  /// No description provided for @examinationResultsTitle.
  ///
  /// In en, this message translates to:
  /// **'Examination results'**
  String get examinationResultsTitle;

  /// No description provided for @homeGreeting.
  ///
  /// In en, this message translates to:
  /// **'Namaskar 👋'**
  String get homeGreeting;

  /// No description provided for @homeQuickActions.
  ///
  /// In en, this message translates to:
  /// **'Quick actions'**
  String get homeQuickActions;

  /// No description provided for @homeServices.
  ///
  /// In en, this message translates to:
  /// **'Services'**
  String get homeServices;

  /// No description provided for @institution.
  ///
  /// In en, this message translates to:
  /// **'Institution'**
  String get institution;

  /// No description provided for @statusActive.
  ///
  /// In en, this message translates to:
  /// **'Active'**
  String get statusActive;

  /// No description provided for @institutionsNoneCached.
  ///
  /// In en, this message translates to:
  /// **'No institutions cached.'**
  String get institutionsNoneCached;

  /// No description provided for @pullToFetchLatest.
  ///
  /// In en, this message translates to:
  /// **'Pull down to fetch the latest data.'**
  String get pullToFetchLatest;

  /// No description provided for @savePreferences.
  ///
  /// In en, this message translates to:
  /// **'Save Preferences'**
  String get savePreferences;

  /// No description provided for @preferencesSaveFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not save preferences on this device.'**
  String get preferencesSaveFailed;

  /// No description provided for @parentSelectChildFirst.
  ///
  /// In en, this message translates to:
  /// **'Select a linked child first'**
  String get parentSelectChildFirst;

  /// No description provided for @parentPortal.
  ///
  /// In en, this message translates to:
  /// **'Parent portal'**
  String get parentPortal;

  /// No description provided for @parentSchoolConnection.
  ///
  /// In en, this message translates to:
  /// **'Your school connection'**
  String get parentSchoolConnection;

  /// No description provided for @parentChild.
  ///
  /// In en, this message translates to:
  /// **'Child'**
  String get parentChild;

  /// No description provided for @parentNoChildren.
  ///
  /// In en, this message translates to:
  /// **'No children linked yet'**
  String get parentNoChildren;

  /// No description provided for @deviceDefault.
  ///
  /// In en, this message translates to:
  /// **'Device default'**
  String get deviceDefault;

  /// No description provided for @report.
  ///
  /// In en, this message translates to:
  /// **'Report'**
  String get report;

  /// No description provided for @reportSavedOnDevice.
  ///
  /// In en, this message translates to:
  /// **'Report saved to this device.'**
  String get reportSavedOnDevice;

  /// No description provided for @refreshStatus.
  ///
  /// In en, this message translates to:
  /// **'Refresh Status'**
  String get refreshStatus;

  /// No description provided for @reportToday.
  ///
  /// In en, this message translates to:
  /// **'Today'**
  String get reportToday;

  /// No description provided for @reportByGrade.
  ///
  /// In en, this message translates to:
  /// **'By grade'**
  String get reportByGrade;

  /// No description provided for @scholarshipChooseStudent.
  ///
  /// In en, this message translates to:
  /// **'Choose a student before submitting.'**
  String get scholarshipChooseStudent;

  /// No description provided for @scholarshipAgreeTerms.
  ///
  /// In en, this message translates to:
  /// **'Please agree to the terms and conditions'**
  String get scholarshipAgreeTerms;

  /// No description provided for @applyForScholarship.
  ///
  /// In en, this message translates to:
  /// **'Apply for Scholarship'**
  String get applyForScholarship;

  /// No description provided for @scholarshipSubmitted.
  ///
  /// In en, this message translates to:
  /// **'Application submitted successfully!'**
  String get scholarshipSubmitted;

  /// No description provided for @uploadDocuments.
  ///
  /// In en, this message translates to:
  /// **'Upload Documents'**
  String get uploadDocuments;

  /// No description provided for @scholarshipApplication.
  ///
  /// In en, this message translates to:
  /// **'Scholarship application'**
  String get scholarshipApplication;

  /// No description provided for @scholarshipStatusTitle.
  ///
  /// In en, this message translates to:
  /// **'Scholarship status'**
  String get scholarshipStatusTitle;

  /// No description provided for @scanDocument.
  ///
  /// In en, this message translates to:
  /// **'Scan document'**
  String get scanDocument;

  /// No description provided for @enrollmentHistory.
  ///
  /// In en, this message translates to:
  /// **'Enrollment history'**
  String get enrollmentHistory;

  /// No description provided for @studentProfile.
  ///
  /// In en, this message translates to:
  /// **'Student profile'**
  String get studentProfile;

  /// No description provided for @viewEnrollmentHistory.
  ///
  /// In en, this message translates to:
  /// **'View enrollment history'**
  String get viewEnrollmentHistory;

  /// No description provided for @captureDocument.
  ///
  /// In en, this message translates to:
  /// **'Capture document'**
  String get captureDocument;

  /// No description provided for @tenantUnsyncedTitle.
  ///
  /// In en, this message translates to:
  /// **'Unsynced work on this device'**
  String get tenantUnsyncedTitle;

  /// No description provided for @tenantStayAndKeep.
  ///
  /// In en, this message translates to:
  /// **'Stay and keep it'**
  String get tenantStayAndKeep;

  /// No description provided for @tenantDiscardAndSwitch.
  ///
  /// In en, this message translates to:
  /// **'Discard and switch'**
  String get tenantDiscardAndSwitch;

  /// No description provided for @attendanceSummaryTitle.
  ///
  /// In en, this message translates to:
  /// **'Attendance summary'**
  String get attendanceSummaryTitle;

  /// No description provided for @attendanceSummaryNoRecords.
  ///
  /// In en, this message translates to:
  /// **'No attendance was recorded in this period.'**
  String get attendanceSummaryNoRecords;
}

class _AppLocalizationsDelegate
    extends LocalizationsDelegate<AppLocalizations> {
  const _AppLocalizationsDelegate();

  @override
  Future<AppLocalizations> load(Locale locale) {
    return SynchronousFuture<AppLocalizations>(lookupAppLocalizations(locale));
  }

  @override
  bool isSupported(Locale locale) => <String>[
    'ar',
    'bn',
    'en',
    'gu',
    'hi',
    'kn',
    'mr',
    'ta',
    'te',
  ].contains(locale.languageCode);

  @override
  bool shouldReload(_AppLocalizationsDelegate old) => false;
}

AppLocalizations lookupAppLocalizations(Locale locale) {
  // Lookup logic when only language code is specified.
  switch (locale.languageCode) {
    case 'ar':
      return AppLocalizationsAr();
    case 'bn':
      return AppLocalizationsBn();
    case 'en':
      return AppLocalizationsEn();
    case 'gu':
      return AppLocalizationsGu();
    case 'hi':
      return AppLocalizationsHi();
    case 'kn':
      return AppLocalizationsKn();
    case 'mr':
      return AppLocalizationsMr();
    case 'ta':
      return AppLocalizationsTa();
    case 'te':
      return AppLocalizationsTe();
  }

  throw FlutterError(
    'AppLocalizations.delegate failed to load unsupported locale "$locale". This is likely '
    'an issue with the localizations generation tool. Please file an issue '
    'on GitHub with a reproducible sample app and the gen-l10n configuration '
    'that was used.',
  );
}
