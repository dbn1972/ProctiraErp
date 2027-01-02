import type { Metadata } from 'next';
import Link from 'next/link';
import { Award, BarChart3, CalendarCheck, ClipboardList, GraduationCap } from 'lucide-react';

import { PageHero } from '@/components/layout/page-hero';
import { Button } from '@/components/ui/button';
import {
  STATUTORY_ATTENDANCE_POINT,
  STATUTORY_CBSE_POINT,
  STATUTORY_CLAIMS,
  STATUTORY_CLAIMS_NOTE,
  STATUTORY_NSP_POINT,
} from '@/lib/statutory-claims';

export const dynamic = 'force-static';

export const metadata: Metadata = {
  title: 'Product overview',
  description:
    'Explore the ProctiraERP modules: students, attendance, assessments, scholarships, analytics, and statutory files across schools, districts, and ministries.',
  alternates: { canonical: '/product' },
  openGraph: {
    title: 'ProctiraERP Product Overview',
    description: 'Modules and capabilities of the ProctiraERP platform.',
    url: '/product',
  },
};

interface FeatureRow {
  readonly id: string;
  readonly icon: typeof GraduationCap;
  readonly kicker: string;
  readonly title: string;
  readonly description: string;
  readonly points: ReadonlyArray<string>;
}

const FEATURE_ROWS: ReadonlyArray<FeatureRow> = [
  {
    id: 'students',
    icon: GraduationCap,
    kicker: 'Student lifecycle',
    title: 'Every student record, complete and current',
    description:
      'Admissions, enrolment, section allocation, transfers, and graduation live in one timeline per student. Identity, guardian details, and a document vault are included.',
    points: [
      'Online admissions with merit lists and seat matrices',
      'Bulk promotion and inter-school transfer certificates',
      'Special needs assessments and accommodation plans',
    ],
  },
  {
    id: 'attendance',
    icon: CalendarCheck,
    kicker: 'Attendance',
    title: 'Attendance that keeps working offline',
    description:
      'Teachers mark a class on the web or in the mobile app. The mobile app saves marks on the device first and sends them when the connection returns; the web form keeps a draft in the browser.',
    points: [
      'One-tap “all present” marking, and an API for punches from registered attendance devices',
      'SMS alerts to guardians for unexplained absences',
      'Attendance summaries by grade from the same register',
      STATUTORY_ATTENDANCE_POINT,
    ],
  },
  {
    id: 'assessments',
    icon: ClipboardList,
    kicker: 'Assessments',
    title: 'From question paper to report card',
    description:
      'Plan exams across boards and terms, capture marks in bulk, moderate grades with full audit history, and publish report cards parents can actually read.',
    points: [
      'CBSE, ICSE, and Maharashtra State Board grading schemes built in',
      'Weighted assessment items per subject, with weighted averages and grades',
      'Result analysis with pass rate, mean score and score distribution by subject, centre, gender and area',
      STATUTORY_CBSE_POINT,
    ],
  },
  {
    id: 'scholarships',
    icon: Award,
    kicker: 'Scholarships',
    title: 'Scholarships that reach the right students',
    description:
      'Eligibility rules match students to the scholarship programs you set up. Applications, review, approval, and disbursement are tracked end to end, with one live application per student and program.',
    points: [
      STATUTORY_NSP_POINT,
      'Utilization report per program',
      'Disbursement records with payment status',
    ],
  },
  {
    id: 'analytics',
    icon: BarChart3,
    kicker: 'Analytics',
    title: 'Decisions backed by live data',
    description:
      'Role dashboards for principals, teachers, staff and parents, and a board roll-up of schools, enrolment, attendance, fees collected and LMS progress. Catalogue reports export as PDF, XLSX or CSV.',
    points: [
      'Board summary with enrolment for each school',
      'Scheduled report runs in PDF, XLSX or CSV',
    ],
  },
];

function CheckItem({ children }: { children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2.5 text-base text-muted-foreground">
      <span
        aria-hidden="true"
        className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-3 w-3"
        >
          <path d="m5 13 4 4L19 7" />
        </svg>
      </span>
      <span>{children}</span>
    </li>
  );
}

/**
 * Product tour page.
 *
 * A bold hero followed by alternating feature rows (one per module), the
 * statutory files list (src/lib/statutory-claims.ts, AIT-T13-012), and a navy
 * call-to-action band.
 */
export default function ProductPage() {
  return (
    <>
      <PageHero
        eyebrow="Product tour"
        title="One platform, every education workflow"
        description="ProctiraERP combines proven modules for students, staff, institutions, finance, and reporting — with SMS alerts, statutory files, and the governance you need to run education at scale."
      />

      <section className="border-b border-border bg-background">
        <div className="container flex flex-wrap gap-3 py-5">
          <Button asChild size="lg">
            <Link href="/contact">Request a demo</Link>
          </Button>
          <Button asChild variant="outline" size="lg">
            <Link href="/installation">Self-host it instead</Link>
          </Button>
        </div>
      </section>

      <section className="container" aria-label="Modules">
        {FEATURE_ROWS.map((row, index) => {
          const Icon = row.icon;
          const flipped = index % 2 === 1;
          return (
            <div
              key={row.id}
              id={row.id}
              className="grid items-center gap-10 border-b border-border py-14 md:grid-cols-2 md:gap-16 lg:py-16"
              style={{ scrollMarginTop: '5rem' }}
            >
              <div className={flipped ? 'md:order-2' : undefined}>
                <p className="text-xs font-bold uppercase tracking-[0.12em] text-primary">
                  {row.kicker}
                </p>
                <h2 className="mt-3 text-2xl font-extrabold tracking-tight text-foreground md:text-3xl">
                  {row.title}
                </h2>
                <p className="mt-4 text-lg leading-relaxed text-muted-foreground">
                  {row.description}
                </p>
                <ul className="mt-6 space-y-3">
                  {row.points.map((point) => (
                    <CheckItem key={point}>{point}</CheckItem>
                  ))}
                </ul>
              </div>

              <div
                aria-hidden="true"
                className={
                  (flipped ? 'md:order-1 ' : '') +
                  'flex h-64 items-center justify-center rounded-2xl border border-border bg-gradient-to-br from-primary/5 to-secondary/40 shadow-sm'
                }
              >
                <span className="flex h-16 w-16 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-lg">
                  <Icon className="h-8 w-8" />
                </span>
              </div>
            </div>
          );
        })}
      </section>

      {/* Statutory files (AIT-T13-012: only reports that are built) */}
      <section
        id="integrations"
        className="border-t border-border bg-secondary/30 py-20"
        aria-labelledby="integrations-heading"
        style={{ scrollMarginTop: '5rem' }}
      >
        <div className="container">
          <div className="mx-auto max-w-2xl text-center">
            <p className="mb-3 text-xs font-bold uppercase tracking-[0.12em] text-primary">
              Statutory files
            </p>
            <h2
              id="integrations-heading"
              className="text-3xl font-extrabold tracking-tight text-foreground md:text-4xl"
            >
              Files for the portals you already use
            </h2>
            <p className="mt-4 text-lg text-muted-foreground">{STATUTORY_CLAIMS_NOTE}</p>
          </div>
          <ul className="mx-auto mt-10 grid max-w-4xl gap-3 md:grid-cols-2">
            {STATUTORY_CLAIMS.map((claim) => (
              <CheckItem key={claim.id}>{claim.text}</CheckItem>
            ))}
          </ul>
        </div>
      </section>

      {/* CTA */}
      <section
        className="border-t border-border bg-primary text-primary-foreground"
        aria-labelledby="product-cta-heading"
      >
        <div className="container py-20 text-center">
          <h2
            id="product-cta-heading"
            className="text-3xl font-extrabold tracking-tight md:text-4xl"
          >
            See the full platform in action
          </h2>
          <p className="mx-auto mt-4 max-w-2xl text-lg text-primary-foreground/80">
            Get a guided walkthrough tailored to your schools, district, or ministry — or spin up
            your own instance from the installation guide.
          </p>
          <div className="mt-8 flex flex-wrap justify-center gap-3">
            <Button asChild variant="accent" size="lg">
              <Link href="/contact">Request a demo</Link>
            </Button>
            <Button
              asChild
              variant="outline"
              size="lg"
              className="bg-transparent text-primary-foreground hover:bg-primary-foreground/10 hover:text-primary-foreground"
            >
              <Link href="/installation">Read the installation guide</Link>
            </Button>
          </div>
        </div>
      </section>
    </>
  );
}
