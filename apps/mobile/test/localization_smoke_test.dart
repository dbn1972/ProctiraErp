import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:proctira_mobile/core/l10n/app_localizations.dart';

/// PRC-L007 locale smoke test: every supported locale resolves every key
/// (no raw key fallback) and no legacy OpenEMIS branding remains.
void main() {
  List<String> values(AppLocalizations l) => <String>[
    l.appTitle,
    l.home,
    l.attendance,
    l.students,
    l.institutions,
    l.notifications,
    l.reports,
    l.assessments,
    l.examinations,
    l.scholarships,
    l.healthRecords,
    l.profile,
    l.settings,
    l.login,
    l.logout,
    l.loading,
    l.retry,
    l.error,
    l.noData,
    l.save,
    l.cancel,
    l.submit,
    l.language,
    l.theme,
    l.lightTheme,
    l.darkTheme,
    l.systemTheme,
    l.notificationPreferences,
    l.offline,
    l.syncing,
    l.syncComplete,
    l.conflictDetected,
    l.keepLocal,
    l.keepServer,
    l.upcoming,
    l.results,
    l.apply,
    l.status,
    l.pending,
    l.approved,
    l.rejected,
  ];

  for (final Locale locale in AppLocalizations.supportedLocales) {
    test('locale ${locale.languageCode} resolves all keys with ProctiraERP '
        'branding', () {
      final AppLocalizations l = lookupAppLocalizations(locale);
      expect(l.appTitle, 'ProctiraERP');
      for (final String v in values(l)) {
        expect(v.trim(), isNotEmpty);
        expect(v.toLowerCase(), isNot(contains('openemis')));
      }
    });
  }

  test('non-English locales are actually translated for core nav keys', () {
    final AppLocalizations en = lookupAppLocalizations(const Locale('en'));
    for (final Locale locale in AppLocalizations.supportedLocales) {
      if (locale.languageCode == 'en') continue;
      final AppLocalizations l = lookupAppLocalizations(locale);
      expect(l.home, isNot(en.home), reason: locale.languageCode);
      expect(l.students, isNot(en.students), reason: locale.languageCode);
    }
  });

  // PRC-L007: strings that used to be hard-coded Text('...') literals.
  List<String> migrated(AppLocalizations l) => <String>[
    l.confirm,
    l.tryAgain,
    l.conflictLocal,
    l.conflictServer,
    l.attendanceSelectClassFirst,
    l.attendanceMarkAllPresentTitle,
    l.attendanceAllPresent,
    l.unlock,
    l.signOut,
    l.signIn,
    l.loginFailed,
    l.loginBiometricNeedsPassword,
    l.unlockWithFingerprint,
    l.examInstructions,
    l.examinationResultsTitle,
    l.homeGreeting,
    l.homeQuickActions,
    l.homeServices,
    l.institution,
    l.statusActive,
    l.institutionsNoneCached,
    l.pullToFetchLatest,
    l.savePreferences,
    l.preferencesSaveFailed,
    l.parentSelectChildFirst,
    l.parentPortal,
    l.parentSchoolConnection,
    l.parentChild,
    l.parentNoChildren,
    l.deviceDefault,
    l.report,
    l.reportSavedOnDevice,
    l.refreshStatus,
    l.reportToday,
    l.reportByGrade,
    l.scholarshipChooseStudent,
    l.scholarshipAgreeTerms,
    l.applyForScholarship,
    l.scholarshipSubmitted,
    l.uploadDocuments,
    l.scholarshipApplication,
    l.scholarshipStatusTitle,
    l.scanDocument,
    l.enrollmentHistory,
    l.studentProfile,
    l.viewEnrollmentHistory,
    l.captureDocument,
    l.tenantUnsyncedTitle,
    l.tenantStayAndKeep,
    l.tenantDiscardAndSwitch,
    l.attendanceSummaryTitle,
    l.attendanceSummaryNoRecords,
  ];

  test('migrated screen strings are translated in every locale (PRC-L007)', () {
    final AppLocalizations en = lookupAppLocalizations(const Locale('en'));
    for (final Locale locale in AppLocalizations.supportedLocales) {
      final AppLocalizations l = lookupAppLocalizations(locale);
      final List<String> got = migrated(l);
      final List<String> english = migrated(en);
      for (int i = 0; i < got.length; i++) {
        expect(got[i].trim(), isNotEmpty, reason: '${locale.languageCode} #$i');
        if (locale.languageCode != 'en') {
          expect(
            got[i],
            isNot(english[i]),
            reason: '${locale.languageCode} #$i',
          );
        }
      }
    }
    expect(
      lookupAppLocalizations(
        const Locale('hi'),
      ).attendanceMarked('Asha', 'present'),
      contains('Asha'),
    );
  });

  test('screens no longer hard-code single-line Text literals (PRC-L007)', () {
    final RegExp literal = RegExp(r"Text\('");
    final List<String> offenders = <String>[];
    for (final FileSystemEntity f in Directory(
      'lib',
    ).listSync(recursive: true)) {
      if (f is! File || !f.path.endsWith('.dart')) continue;
      if (f.path.contains('core/l10n/')) continue;
      final List<String> lines = f.readAsLinesSync();
      for (int i = 0; i < lines.length; i++) {
        if (literal.hasMatch(lines[i])) offenders.add('${f.path}:${i + 1}');
      }
    }
    expect(offenders, isEmpty);
  });
}
