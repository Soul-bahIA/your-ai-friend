// Control Center (CC LOT 1) — éléments communs : badge de tonalité, champs « raison » et « code TOTP ».
import type { ReactNode } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TONE_CLASSES, type Tone } from "@/lib/approvals";
import { REASON_MAX } from "@/lib/controlCenter";

export const ToneBadge = ({ tone, children, testId }: { tone: Tone; children: ReactNode; testId?: string }) => (
  <span data-testid={testId} className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold ${TONE_CLASSES[tone]}`}>
    {children}
  </span>
);

export const ReasonField = ({ id, value, onChange, label = "Raison (obligatoire)", placeholder = "Pourquoi ce changement ?", autoFocus = false }: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  label?: string;
  placeholder?: string;
  /** Le formulaire remplace le bouton cliqué : le focus va au champ (clavier, lecteur d'écran). */
  autoFocus?: boolean;
}) => (
  <div className="space-y-1">
    <Label htmlFor={id} className="text-xs">{label}</Label>
    <Input id={id} value={value} maxLength={REASON_MAX} placeholder={placeholder} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} />
  </div>
);

export const TotpField = ({ id, value, onChange, hint = "Code à 6 chiffres de votre application d'authentification (inutile si vous avez confirmé il y a moins de 5 min)." }: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
}) => (
  <div className="space-y-1">
    <Label htmlFor={id} className="text-xs">Code TOTP</Label>
    <Input
      id={id}
      value={value}
      inputMode="numeric"
      autoComplete="one-time-code"
      maxLength={20}
      placeholder="123456"
      className="font-mono w-36"
      onChange={(e) => onChange(e.target.value)}
    />
    <p className="text-[10px] text-muted-foreground">{hint}</p>
  </div>
);
