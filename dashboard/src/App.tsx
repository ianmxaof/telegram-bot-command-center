import type { ReactNode } from "react";
import { BrowserRouter, Routes, Route, NavLink, Navigate } from "react-router-dom";
import { Scheduler } from "./panels/Scheduler";
import { Sources } from "./panels/Sources";
import { ContentPools } from "./panels/ContentPools";
import { MediaLibrary } from "./panels/MediaLibrary";
import { TagsPanel } from "./panels/TagsPanel";
import { DashboardHeaderToolbar } from "./components/DashboardHeaderToolbar";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ScrapeRunBanner } from "./components/ScrapeRunBanner";
import { TbccClipboardInit } from "./components/TbccClipboardInit";
import { SchedulerOnTrackCounter } from "./components/SchedulerOnTrackCounter";

const nav = [
  { to: "/scheduler", label: "Scheduler", badge: "scheduler" as const },
  { to: "/sources", label: "Sources", badge: null },
  { to: "/pools", label: "Pools", badge: null },
  { to: "/media", label: "Media", badge: null },
  { to: "/tags", label: "Tags", badge: null },
];

function Panel({ name, children }: { name: string; children: ReactNode }) {
  return <ErrorBoundary name={name}>{children}</ErrorBoundary>;
}

function App() {
  return (
    <BrowserRouter>
      <TbccClipboardInit />
      <div className="min-h-screen flex flex-col">
        <ScrapeRunBanner />
        <nav className="bg-slate-800 border-b border-slate-700 px-4 py-3 flex gap-4">
          <span className="font-bold text-slate-200 mr-4 flex items-center gap-2">
            <img src="/favicon-32x32.png" alt="" width={22} height={22} className="rounded-sm" />
            TBCC
          </span>
          {nav.map(({ to, label, badge }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                `inline-flex items-center gap-1.5 ${isActive ? "text-cyan-400 font-medium" : "text-slate-400 hover:text-slate-200"}`
              }
            >
              {label}
              {badge === "scheduler" ? <SchedulerOnTrackCounter variant="compact" /> : null}
            </NavLink>
          ))}
          <DashboardHeaderToolbar />
        </nav>
        <main className="flex-1 min-w-0 p-6">
          <Routes>
            <Route path="/" element={<Navigate to="/scheduler" replace />} />
            <Route path="/scheduler" element={<Panel name="Scheduler"><Scheduler /></Panel>} />
            <Route path="/sources" element={<Panel name="Sources"><Sources /></Panel>} />
            <Route path="/pools" element={<Panel name="Pools"><ContentPools /></Panel>} />
            <Route path="/media" element={<Panel name="Media"><MediaLibrary /></Panel>} />
            <Route path="/tags" element={<Panel name="Tags"><TagsPanel /></Panel>} />
            <Route path="*" element={<p className="text-slate-400">No route matches this URL.</p>} />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}

export default App;
