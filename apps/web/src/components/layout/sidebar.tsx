'use client';

import { useTranslations } from 'next-intl';
import { usePathname } from 'next/navigation';
import Link from 'next/link';

import { useAuth } from '@/providers/AuthProvider';
import { navRolesAllowHref } from '@/lib/auth/domain-route-guards';

import { filterNavItemsByAccess, type NavPermissionItem } from './nav-permissions';
import {
  formatInstitutionSwitcher,
  formatTenantSwitcher,
  initialsFromName,
  navGroupLabel,
} from '@/lib/institutions/directory-presentation';
import { useInstitutionScope } from '@/lib/institutions/institution-scope';
import { useOptionalBrand } from '@/providers/BrandConfigProvider';
import { useDirectoryContext } from '@/lib/institutions/use-directory-context';
import { BrandWordmark } from '@/components/brand/BrandWordmark';
import { DEFAULT_BRAND } from '@/lib/branding/default-brand';

/** Navigation items for the sidebar (W2-UX-03: permission + role gated). */
export const navItems = [
  { key: 'dashboard', href: '/', icon: 'HomeIcon', requiredPermissions: [] },
  {
    key: 'institutions',
    href: '/institutions',
    icon: 'BuildingIcon',
    requiredPermissions: ['institution.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'academicPeriods',
    href: '/academic-periods',
    icon: 'CalendarIcon',
    requiredPermissions: ['institution.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'students',
    href: '/students',
    icon: 'UsersIcon',
    requiredPermissions: ['student.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'admissions',
    href: '/admissions',
    icon: 'ClipboardIcon',
    requiredPermissions: ['student.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'staff',
    href: '/staff',
    icon: 'BriefcaseIcon',
    requiredPermissions: ['staff.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'assessments',
    href: '/assessments',
    icon: 'ClipboardIcon',
    requiredPermissions: ['assessment.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'attendance',
    href: '/attendance',
    icon: 'CheckCircleIcon',
    requiredPermissions: ['attendance.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'examinations',
    href: '/examinations',
    icon: 'DocumentIcon',
    requiredPermissions: ['examination.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'lms',
    href: '/lms',
    icon: 'BookOpenIcon',
    requiredPermissions: ['lms.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'scholarships',
    href: '/scholarships',
    icon: 'AcademicCapIcon',
    requiredPermissions: ['scholarship.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'health',
    href: '/health',
    icon: 'HeartIcon',
    requiredPermissions: ['health.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'fees',
    href: '/fees',
    icon: 'CurrencyIcon',
    requiredPermissions: ['fees.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'transport',
    href: '/transport',
    icon: 'BusIcon',
    requiredPermissions: ['transport.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'hostel',
    href: '/hostel',
    icon: 'BedIcon',
    requiredPermissions: ['hostel.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'library',
    href: '/library',
    icon: 'BookOpenIcon',
    requiredPermissions: ['library.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'communication',
    href: '/communication',
    icon: 'MegaphoneIcon',
    requiredPermissions: ['communication.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'notifications',
    href: '/notifications',
    icon: 'BellIcon',
    requiredPermissions: [],
  },
  {
    key: 'parentPortal',
    href: '/parent',
    icon: 'UserGroupIcon',
    requiredPermissions: [],
    requiredRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'workflows',
    href: '/workflows',
    icon: 'ArrowPathIcon',
    requiredPermissions: ['workflow.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'dataWarehouse',
    href: '/data-warehouse',
    icon: 'DatabaseIcon',
    requiredPermissions: ['data-warehouse.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'reports',
    href: '/reports',
    icon: 'ChartBarIcon',
    requiredPermissions: ['report.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    // Statutory PR-A: shown only to the statutory-reports route roles (navRolesAllowHref).
    key: 'statutoryReports',
    href: '/statutory-reports',
    icon: 'DocumentIcon',
    requiredPermissions: ['statutory-report.read'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
  {
    key: 'admin',
    href: '/admin',
    icon: 'CogIcon',
    requiredPermissions: [],
    requiredRoleSubstrings: ['admin', 'principal', 'super-admin'],
    hideForRoleSubstrings: ['parent', 'guardian'],
  },
] as const satisfies readonly NavPermissionItem[];

type IconName = (typeof navItems)[number]['icon'];

/**
 * Session JWTs do not carry permission claims; `AuthUser.permissions` is
 * derived from roles (lib/auth/role-permissions.ts, PRC-H028). Principals and
 * admins additionally keep these modules; the API remains the authorization
 * check.
 */
const ROLE_VISIBLE_NAV = new Set([
  'institutions',
  'academicPeriods',
  'students',
  'admissions',
  'staff',
  'assessments',
  'attendance',
  'examinations',
  'lms',
  'scholarships',
  'health',
]);

/**
 * Sidebar navigation component (Design System v2.0).
 * Deep-navy chrome with per-module stroke icons and an active rail.
 * Supports RTL layout automatically via CSS dir attribute.
 */
export function Sidebar() {
  const t = useTranslations('nav');
  const pathname = usePathname();
  const { user, status } = useAuth();
  const brand = useOptionalBrand();
  const directory = useDirectoryContext();
  const institutionScope = useInstitutionScope();

  const organizationName =
    directory?.organizationName?.trim() || brand?.name?.trim() || 'Organization';
  const schoolCount = institutionScope
    ? (directory?.schools?.[institutionScope.id]?.studentCount ?? null)
    : null;
  const switcher = institutionScope
    ? formatInstitutionSwitcher({
        organizationName,
        boardLabel: directory?.boardLabel ?? null,
        areaLabel: institutionScope.areaLabel,
        studentCount: schoolCount,
      })
    : formatTenantSwitcher({
        organizationName,
        boardLabel: directory?.boardLabel ?? null,
        studentCount: directory?.studentsEnrolled ?? null,
      });

  const visibleItems = filterNavItemsByAccess(
    navItems.map((item) =>
      ROLE_VISIBLE_NAV.has(item.key)
        ? { ...item, allowRoleSubstrings: ['principal', 'admin', 'super-admin'] as const }
        : item,
    ),
    user?.permissions ?? [],
    user?.roles ?? [],
  ).filter((item) => navRolesAllowHref(item.href, user?.roles ?? []));

  return (
    <aside className="flex h-full min-h-0 w-64 shrink-0 flex-col self-stretch bg-[var(--color-navy-900)] text-slate-300">
      {/* Logo */}
      <div className="flex h-16 items-center gap-2.5 px-5">
        <span
          className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-[var(--color-primary-500)] to-[var(--color-primary-700)] text-[15px] font-extrabold text-white"
          aria-hidden="true"
        >
          P
        </span>
        <Link
          href="/"
          aria-label={`${brand?.brand.name ?? DEFAULT_BRAND.name} home`}
          className="inline-flex min-h-12 items-center text-[15px] font-bold tracking-tight text-white"
        >
          <BrandWordmark accentClassName="text-[var(--color-primary-400)]" />
        </Link>
      </div>

      <div className="mx-3 mb-2 rounded-lg bg-white/5 px-3 py-2.5" data-testid="tenant-switcher">
        {status === 'loading' ? (
          <div className="flex items-center gap-2.5" data-testid="tenant-switcher-skeleton">
            <span className="h-8 w-8 animate-pulse rounded-md bg-white/10" />
            <span className="h-8 flex-1 animate-pulse rounded-md bg-white/10" />
          </div>
        ) : (
          <div className="flex items-start gap-2.5">
            <span
              aria-hidden="true"
              className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-white/10 text-[11px] font-bold text-white"
            >
              {initialsFromName(switcher.title)}
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold leading-snug text-white">
                {switcher.title}
              </p>
              {switcher.lines.map((line) => (
                <p
                  key={line}
                  className="whitespace-normal break-words text-[11px] leading-snug text-slate-400"
                >
                  {line}
                </p>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Navigation Links */}
      <nav className="flex-1 overflow-y-auto px-3 py-3" aria-label="Main navigation">
        {status === 'loading' ? (
          <div className="space-y-2 px-3" data-testid="sidebar-nav-skeleton" aria-hidden="true">
            {Array.from({ length: 8 }).map((_, index) => (
              <div key={index} className="h-8 animate-pulse rounded-md bg-white/10" />
            ))}
          </div>
        ) : (
          <ul className="space-y-0.5" role="list">
            {visibleItems.map((item, index) => {
              const isActive =
                item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
              const group = navGroupLabel(item.key);
              const previous = index > 0 ? visibleItems[index - 1] : undefined;
              const showGroup = group && navGroupLabel(previous?.key ?? '') !== group;

              return (
                <li key={item.key}>
                  {showGroup ? (
                    <p className="px-3 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                      {group}
                    </p>
                  ) : null}
                  <Link
                    href={item.href}
                    className={`sidebar-link ${
                      isActive ? 'sidebar-link-active' : 'sidebar-link-inactive'
                    }`}
                    aria-current={isActive ? 'page' : undefined}
                    data-testid={`sidebar-link-${item.key}`}
                  >
                    <NavIcon name={item.icon} />
                    <span>{t(item.key)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </nav>
      <div className="mt-auto border-t border-white/10 px-3 py-3">
        <Link
          href="/help"
          className="sidebar-link sidebar-link-inactive"
          data-testid="sidebar-link-help"
        >
          <span>Help &amp; Support</span>
        </Link>
      </div>
    </aside>
  );
}

/** Lucide-style stroke icon paths, one per module. */
const ICON_PATHS: Record<IconName, string> = {
  HomeIcon: 'm3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 22V12h6v10',
  BuildingIcon: 'm4 6 8-4 8 4 M18 10l4 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8l4-2 M18 5v17 M6 5v17',
  CalendarIcon:
    'M8 2v4 M16 2v4 M3 10h18 M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
  UsersIcon:
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z',
  BriefcaseIcon:
    'M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16 M4 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z',
  ClipboardIcon:
    'M9 2h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2 M9 12h6 M9 16h6',
  CheckCircleIcon: 'M22 11.08V12a10 10 0 1 1-5.93-9.14 M22 4 12 14.01l-3-3',
  DocumentIcon:
    'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8',
  AcademicCapIcon: 'M22 10v6 M2 10l10-5 10 5-10 5z M6 12v5c3 3 9 3 12 0v-5',
  HeartIcon:
    'M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7z',
  UserGroupIcon:
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z M22 21v-2a4 4 0 0 0-3-3.87 M17 3.13a4 4 0 0 1 0 7.74',
  CurrencyIcon: 'M12 2v20 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6',
  BellIcon: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9 M10.3 21a1.94 1.94 0 0 0 3.4 0',
  BusIcon:
    'M8 6v6 M16 6v6 M2 12h20v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6z M4 18v2 M20 18v2 M6 6h12a2 2 0 0 1 2 2v4H4V8a2 2 0 0 1 2-2z',
  MegaphoneIcon: 'm3 11 18-5v12L3 14v-3z M11.6 16.8a3 3 0 1 1-5.8-1.6',
  BedIcon: 'M2 4v16 M2 8h20v8 M6 8V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2 M6 12h4',
  BookOpenIcon:
    'M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z',
  ArrowPathIcon:
    'M6 3v12 M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M18 9a9 9 0 0 1-9 9',
  DatabaseIcon:
    'M12 8c4.97 0 9-1.34 9-3s-4.03-3-9-3-9 1.34-9 3 4.03 3 9 3z M21 12c0 1.66-4 3-9 3s-9-1.34-9-3 M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5',
  ChartBarIcon: 'M12 20v-10 M18 20V4 M6 20v-4',
  CogIcon:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
};

/** Per-module stroke icon (inline SVG, lucide-style). */
function NavIcon({ name }: { name: IconName }) {
  return (
    <span
      className="inline-flex h-5 w-5 items-center justify-center text-current opacity-85"
      aria-hidden="true"
    >
      <svg
        className="h-[17px] w-[17px]"
        fill="none"
        viewBox="0 0 24 24"
        strokeWidth={2}
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={ICON_PATHS[name]} />
      </svg>
    </span>
  );
}
