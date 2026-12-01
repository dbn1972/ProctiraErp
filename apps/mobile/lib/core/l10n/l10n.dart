import 'package:flutter/widgets.dart';

import 'app_localizations.dart';

export 'app_localizations.dart';

/// PRC-L007: helpers on top of the gen_l10n [AppLocalizations] generated from
/// `lib/l10n/app_<locale>.arb`.
extension AppLocalizationsContext on BuildContext {
  /// Strings for the active locale. Falls back to English when no
  /// [AppLocalizations.delegate] is installed above this context (isolated
  /// widget tests), matching the old hand-rolled lookup's English fallback.
  AppLocalizations get l10n =>
      Localizations.of<AppLocalizations>(this, AppLocalizations) ??
      lookupAppLocalizations(const Locale('en'));
}

extension AppLocalizationsDocumentCategory on AppLocalizations {
  /// Label for a captured-document category code (PRC-H016). Unknown codes
  /// are shown as-is.
  String documentCategory(String category) {
    switch (category) {
      case 'birth_certificate':
        return documentCategoryBirthCertificate;
      case 'transfer_certificate':
        return documentCategoryTransferCertificate;
      case 'passport':
        return documentCategoryPassport;
      case 'national_id':
        return documentCategoryNationalId;
      case 'medical':
        return documentCategoryMedical;
      case 'address_proof':
        return documentCategoryAddressProof;
      case 'previous_marksheet':
        return documentCategoryPreviousMarksheet;
      case 'other':
        return documentCategoryOther;
      default:
        return category;
    }
  }
}
