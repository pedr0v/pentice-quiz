import type { ReactNode } from "react";

/** The dark band at the top of a page, with the Pentice lockup at the left. */
export function BrandBand({ className, children }: { className: string; children?: ReactNode }) {
  return (
    <header className="brand-band">
      <div className={className}>
        {/* One image for a screen reader, so it does not spell the capital letters. */}
        <div className="brand" role="img" aria-label="Pentice">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-word">PENTICE</span>
        </div>
        {children}
      </div>
    </header>
  );
}
