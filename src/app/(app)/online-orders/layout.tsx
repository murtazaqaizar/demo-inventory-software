const stamp = () => String(Date.now());

// The stamp lets a form see whether its page was drawn again after a save
// (useAction in order-forms.tsx).
export default function OnlineOrdersLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <span id="drawn-at" data-at={stamp()} hidden />
      {children}
    </>
  );
}
