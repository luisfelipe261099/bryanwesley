"use client";

import { Printer } from "lucide-react";

export function Imprimir() {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="btn-royal label inline-flex min-h-[44px] items-center gap-2 rounded-full px-5 text-white"
    >
      <Printer className="h-4 w-4" />
      Imprimir ou salvar PDF
    </button>
  );
}
