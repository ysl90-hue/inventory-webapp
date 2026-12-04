"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

export function AppDialog({
  label,
  className = "",
  onDismiss,
  children,
}: {
  label: string;
  className?: string;
  onDismiss?: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className={`scannerOverlay ${className}`}
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        onDismiss?.();
      }}
      onMouseDown={onDismiss ? (event) => {
        if (event.target === event.currentTarget) onDismiss();
      } : undefined}
    >
      {children}
    </dialog>
  );
}
