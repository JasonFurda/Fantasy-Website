"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import BetaBadge from "@/components/BetaBadge";

type NavItem = {
  href: string;
  label: string;
  /** Labelled "Beta" in the menu. */
  beta?: boolean;
  /** Only shown once the visitor has picked their team (my-team cookie). */
  needsTeam?: boolean;
};

const NAV: NavItem[] = [
  { href: "/", label: "Home" },
  { href: "/articles", label: "Articles" },
  { href: "/standings", label: "Standings" },
  { href: "/power-rankings", label: "Power Rankings" },
  { href: "/matchups", label: "Matchups" },
  { href: "/pickems", label: "Pick'ems", beta: true, needsTeam: true },
  { href: "/teams", label: "Teams" },
  { href: "/year-stats", label: "Year Stats" },
  { href: "/player-comparisons", label: "Players" },
  { href: "/draft-recap", label: "Draft Recap" },
  { href: "/trades", label: "Trades" },
  { href: "/defense-stats", label: "Defense Stats" },
];

export default function SiteNav() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const isActive = (href: string) =>
    href === "/" ? pathname === "/" : pathname.startsWith(href);

  // Team-only items are hidden until <html> carries data-my-team, which the
  // head script (MY_TEAM_HEAD_SCRIPT) sets from the cookie before first paint
  // and setMyTeamAttr updates when the team changes. Pure CSS, so CDN-cached
  // pages show the right menu with no flash and no server-side cookie read.
  // (Class names are spelled out in full so Tailwind can see them.)
  const teamOnly = (item: NavItem, display: "inline-flex" | "flex") =>
    !item.needsTeam
      ? ""
      : display === "flex"
        ? "hidden [[data-my-team]_&]:flex"
        : "hidden [[data-my-team]_&]:inline-flex";

  return (
    <>
      {/* Desktop */}
      {/* Tighter spacing until 2xl so all items (incl. team-only Pick'ems)
          fit on one line at 1280px. */}
      <nav className="hidden items-center gap-0.5 text-sm xl:flex 2xl:gap-1">
        {NAV.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            prefetch={item.needsTeam ? false : undefined}
            className={`whitespace-nowrap rounded-md px-2.5 py-1.5 transition-colors hover:bg-surface-2 hover:text-foreground 2xl:px-3 ${
              isActive(item.href) ? "text-foreground" : "text-muted"
            } ${teamOnly(item, "inline-flex")} items-center gap-1.5`}
          >
            {item.label}
            {item.beta && <BetaBadge />}
          </Link>
        ))}
      </nav>

      {/* Mobile toggle */}
      <button
        onClick={() => setOpen((o) => !o)}
        aria-label="Menu"
        aria-expanded={open}
        className="rounded-md p-2 text-foreground xl:hidden"
      >
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          {open ? (
            <path d="M6 6l12 12M6 18L18 6" />
          ) : (
            <>
              <path d="M3 6h18" />
              <path d="M3 12h18" />
              <path d="M3 18h18" />
            </>
          )}
        </svg>
      </button>

      {/* Mobile dropdown */}
      {open && (
        <div className="absolute inset-x-0 top-full border-b border-border bg-surface xl:hidden">
          <nav className="mx-auto flex max-w-5xl flex-col px-3 py-2">
            {NAV.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                prefetch={item.needsTeam ? false : undefined}
                onClick={() => setOpen(false)}
                className={`rounded-md px-3 py-2.5 text-sm transition-colors hover:bg-surface-2 ${
                  isActive(item.href) ? "text-foreground" : "text-muted"
                } ${teamOnly(item, "flex")} items-center gap-2`}
              >
                {item.label}
                {item.beta && <BetaBadge />}
              </Link>
            ))}
          </nav>
        </div>
      )}
    </>
  );
}
