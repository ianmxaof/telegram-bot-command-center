import { WatermarkGlobalToggle } from "./WatermarkGlobalToggle";

/** Upper-right header controls. */
export function DashboardHeaderToolbar() {
  return (
    <div className="ml-auto flex items-center gap-2 pl-3 border-l border-slate-700/80">
      <WatermarkGlobalToggle />
    </div>
  );
}
