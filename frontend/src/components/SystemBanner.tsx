// CC LOT 1 — bandeau permanent : STOP SOULBAH (rouge) ou SAFE MODE (orange) visible sur toutes les pages.
import { Link } from "react-router-dom";
import { OctagonX, ShieldAlert } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { useSystemState } from "@/hooks/useSystemState";

const SystemBanner = () => {
  const { user } = useAuth();
  const { state } = useSystemState(!!user);
  if (!state || (!state.emergency_stop && !state.safe_mode)) return null;
  if (state.emergency_stop) {
    return (
      <div role="alert" data-testid="system-banner" className="flex items-center gap-3 border-b border-destructive/50 bg-destructive/15 px-4 py-2 text-sm text-destructive">
        <OctagonX className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="font-semibold">STOP SOULBAH actif</span>
        <span className="truncate text-destructive/90">— aucun agent ne travaille. {state.emergency_stop_reason ?? ""}</span>
        <Link to="/control-center" className="ml-auto shrink-0 underline underline-offset-2">Control Center</Link>
      </div>
    );
  }
  return (
    <div role="status" data-testid="system-banner" className="flex items-center gap-3 border-b border-warning/50 bg-warning/15 px-4 py-2 text-sm text-warning">
      <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="font-semibold">SAFE MODE</span>
      <span className="truncate">— lecture seule, toute écriture est refusée. {state.safe_mode_reason ?? ""}</span>
      <Link to="/control-center" className="ml-auto shrink-0 underline underline-offset-2">Control Center</Link>
    </div>
  );
};

export default SystemBanner;
