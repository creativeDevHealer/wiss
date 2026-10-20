"use client";

import { useState, type CSSProperties } from "react";
import { unchangedWordPrefix } from "@/lib/live-lines";
import styles from "./LiveText.module.css";

/** The complete text is readable immediately. No typewriter queue can lag behind speech. */
export function LiveText({ text }: { text: string }) {
  const [shown, setShown] = useState({ text, prefix: 0, revision: 0 });
  if (shown.text !== text) {
    setShown({
      text,
      prefix: unchangedWordPrefix(shown.text, text),
      revision: shown.revision + 1,
    });
  }
  return (
    <>
      {shown.text.slice(0, shown.prefix)}
      <span key={shown.revision}>
        {shown.text.slice(shown.prefix).split(/(\s+)/u).map((word, index) =>
          /^\s*$/u.test(word) ? word : (
            <span
              key={index}
              className={styles.arriving}
              style={{ "--arrival-delay": `${Math.min(Math.floor(index / 2) * 24, 180)}ms` } as CSSProperties}
            >
              {word}
            </span>
          ),
        )}
      </span>
    </>
  );
}
