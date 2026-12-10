import type { OgImageContext, OgImageFormat } from "@vincle/ssg";

import docs from "../../docs.config.js";
import { tabFor } from "../lib/sidebar.js";

/** The docs' dark theme, so a shared link looks like the page it opens. */
const COLOR = {
  bg: "#101b2b",
  text: "#edf2f8",
  secondary: "#a5b5ca",
  accent: "#8db5ff",
  border: "#293b53",
};

/** Lossy WebP: about a quarter of the weight of the PNG for these gradients. */
export const format: OgImageFormat = { type: "webp", quality: 90 };

export default function Card({ url, title, description }: OgImageContext) {
  const section = tabFor(docs.tabs, url)?.label ?? null;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        padding: 80,
        background: `radial-gradient(circle at 100% 0%, #1b3357 0%, ${COLOR.bg} 90%)`,
        border: `1px solid ${COLOR.border}`,
        color: COLOR.text,
        fontFamily: "Inter",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 24 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 72,
            height: 72,
            borderRadius: 16,
            background: COLOR.text,
            color: COLOR.bg,
            fontSize: 40,
            fontWeight: 700,
          }}
        >
          v.
        </div>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <span style={{ fontSize: 32, fontWeight: 700 }}>Vincle</span>
          <span style={{ fontSize: 22, color: COLOR.secondary }}>vincle.cjean.fr</span>
        </div>
        {section ? (
          <span
            style={{
              marginLeft: "auto",
              fontSize: 26,
              fontWeight: 700,
              letterSpacing: 3,
              color: COLOR.accent,
            }}
          >
            {section.toUpperCase()}
          </span>
        ) : null}
      </div>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          flexGrow: 1,
          justifyContent: "flex-end",
          gap: 24,
        }}
      >
        <span
          style={{
            fontSize: 64,
            fontWeight: 700,
            lineHeight: 1.2,
            lineClamp: 2,
            letterSpacing: -1,
          }}
        >
          {title}
        </span>
        <span style={{ fontSize: 32, lineHeight: 1.45, lineClamp: 3, color: COLOR.secondary }}>
          {description}
        </span>
        <div style={{ width: 96, height: 6, borderRadius: 3, background: COLOR.accent }} />
      </div>
    </div>
  );
}
