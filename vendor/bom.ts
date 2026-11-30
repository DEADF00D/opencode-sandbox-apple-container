/** Vendored from opencode (packages/util/src/bom.ts), MIT License, Copyright (c) 2025 opencode. */
const value = String.fromCharCode(0xfeff)

export const Bom = {
  split(text: string) {
    const stripped = text.replace(/^﻿+/, "")
    return { bom: stripped.length !== text.length, text: stripped }
  },
  join(text: string, bom: boolean) {
    const stripped = Bom.split(text).text
    return bom ? value + stripped : stripped
  },
}
