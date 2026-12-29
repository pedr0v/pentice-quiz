/** The Pentice lockup. It has the text color of the header around it. */
export function Brand() {
  return (
    // One image for a screen reader, so it does not spell the capital letters.
    <div className="brand" role="img" aria-label="Pentice">
      <span className="brand-mark" aria-hidden="true" />
      <span className="brand-word">PENTICE</span>
    </div>
  );
}
