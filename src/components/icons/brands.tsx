/**
 * Third-party marks. These belong to their owners and are used only to label
 * the integration they identify — replace with the official assets from each
 * provider's brand kit before shipping (asset-kit/brand-marks/README.md).
 *
 * Geometry and colour here were read off the reference screens pixel by pixel
 * so the integrations rail matches: each mark fills a ~20px rounded square.
 */

export function GoogleG({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M45.12 24.5c0-1.56-.14-3.06-.4-4.5H24v8.51h11.84c-.51 2.75-2.06 5.08-4.39 6.64v5.52h7.11c4.16-3.83 6.56-9.47 6.56-16.17z"
      />
      <path
        fill="#34A853"
        d="M24 46c5.94 0 10.92-1.97 14.56-5.33l-7.11-5.52c-1.97 1.32-4.49 2.1-7.45 2.1-5.73 0-10.58-3.87-12.31-9.07H4.34v5.7A21.99 21.99 0 0 0 24 46z"
      />
      <path
        fill="#FBBC05"
        d="M11.69 28.18A13.2 13.2 0 0 1 11 24c0-1.45.25-2.86.69-4.18v-5.7H4.34A22 22 0 0 0 2 24c0 3.55.85 6.91 2.34 9.88l7.35-5.7z"
      />
      <path
        fill="#EA4335"
        d="M24 10.75c3.23 0 6.13 1.11 8.41 3.29l6.31-6.31C34.91 4.18 29.93 2 24 2 15.4 2 7.96 6.93 4.34 14.12l7.35 5.7c1.73-5.2 6.58-9.07 12.31-9.07z"
      />
    </svg>
  );
}

/** Zoom: deep brand blue rounded square, white camera with the lens to the end. */
export function ZoomMark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect width="24" height="24" rx="5.5" fill="#0B5CFF" />
      <path
        fill="#fff"
        d="M5.5 9.15c0-.8.65-1.45 1.45-1.45h5.15c.8 0 1.45.65 1.45 1.45v5.7c0 .8-.65 1.45-1.45 1.45H6.95c-.8 0-1.45-.65-1.45-1.45v-5.7Z"
      />
      <path
        fill="#fff"
        d="M14.35 10.75 17.5 8.6c.4-.27.95.02.95.5v5.8c0 .48-.55.77-.95.5l-3.15-2.15v-2.5Z"
      />
    </svg>
  );
}

/**
 * Google Calendar: white body inside a blue top-and-left band, a yellow right
 * band, a green base and the small corner where they meet, with "31" centred.
 */
export function GCalMark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <defs>
        <clipPath id="gcal-clip">
          <rect x="2" y="2" width="20" height="19.4" rx="3" />
        </clipPath>
      </defs>
      <g clipPath="url(#gcal-clip)">
        <rect x="2" y="2" width="20" height="19.4" fill="#fff" />
        <rect x="2" y="2" width="20" height="4.2" fill="#4285F4" />
        <rect x="2" y="2" width="5.1" height="14.6" fill="#4285F4" />
        <rect x="16.9" y="6.2" width="5.1" height="10.4" fill="#FBBC04" />
        <rect x="2" y="16.6" width="14.9" height="4.8" fill="#34A853" />
        <path d="M16.9 16.6H22l-5.1 4.8Z" fill="#EA4335" />
      </g>
      <text
        x="12"
        y="14.4"
        textAnchor="middle"
        fontSize="7.2"
        fontWeight="700"
        fill="#4285F4"
        fontFamily="Arial, Helvetica, sans-serif"
      >
        31
      </text>
    </svg>
  );
}

/** WhatsApp: the mark outlined in brand green on a pale green rounded square. */
export function WhatsAppMark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect width="24" height="24" rx="5.5" fill="#E7F8EF" />
      <path
        fill="#25D366"
        d="M12.02 4.5a7.4 7.4 0 0 0-6.3 11.3l-1.1 4.02 4.12-1.08A7.4 7.4 0 1 0 12.02 4.5Zm0 1.5a5.9 5.9 0 0 1 4.97 9.06l-.2.32.63 2.3-2.36-.62-.31.18a5.9 5.9 0 0 1-8.83-5.13A5.9 5.9 0 0 1 12.02 6Z"
      />
      <path
        fill="#25D366"
        d="M9.62 8.62c-.14-.32-.29-.33-.42-.33h-.36a.7.7 0 0 0-.5.23c-.18.19-.66.64-.66 1.56s.68 1.81.77 1.94c.1.12 1.31 2.1 3.24 2.86 1.6.63 1.93.5 2.28.47.35-.03 1.12-.46 1.28-.9.16-.44.16-.82.11-.9-.05-.08-.18-.12-.38-.22-.2-.1-1.17-.58-1.35-.64-.18-.07-.31-.1-.44.1-.13.19-.5.63-.61.76-.11.13-.23.14-.42.05a5.4 5.4 0 0 1-1.59-.98 6 6 0 0 1-1.1-1.37c-.11-.2-.01-.3.09-.4.09-.09.2-.23.3-.35.1-.12.13-.2.2-.34.06-.13.03-.25-.02-.35-.05-.1-.44-1.06-.6-1.45Z"
      />
    </svg>
  );
}

/** Google Meet. */
export function MeetMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="2" y="6" width="13" height="12" rx="2.2" fill="#00832D" />
      <path d="M15 10.2 21 7v10l-6-3.2v-3.6z" fill="#00AC47" />
      <path d="M15 10.2 21 7v3h-6v-.8z" fill="#31A950" />
      <path d="M2 13h6v5H4.2A2.2 2.2 0 0 1 2 15.8V13z" fill="#0066DA" />
      <path d="M8 6h5v6H8V6z" fill="#E94235" opacity=".9" />
      <path d="M2 8.2C2 6.98 2.98 6 4.2 6H8v6H2V8.2z" fill="#FFBA00" />
      <path d="M8 12h7v6H8v-6z" fill="#00832D" />
    </svg>
  );
}

/** Microsoft Teams: the two people behind a violet tile with a white "T". */
export function TeamsMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="18.4" cy="6.4" r="2.3" fill="#7B83EB" />
      <path d="M15.6 9.8h5.2c.66 0 1.2.54 1.2 1.2v4.2a3.2 3.2 0 0 1-3.2 3.2h-.1a3.2 3.2 0 0 1-3.1-2.4V9.8Z" fill="#7B83EB" />
      <circle cx="11.8" cy="5.2" r="3" fill="#5059C9" />
      <path d="M7.4 9.2h8.4c.55 0 1 .45 1 1v6.1a4.9 4.9 0 0 1-9.4 1.9V9.2Z" fill="#5059C9" />
      <rect x="2" y="7" width="11" height="11" rx="1.6" fill="#4B53BC" />
      <path d="M10.6 9.8H4.4v1.4h2.4v5.2h1.4v-5.2h2.4V9.8Z" fill="#fff" />
    </svg>
  );
}

/** Outlook: the light-blue mail page behind a dark-blue tile with a white "O". */
export function OutlookMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="8" y="4" width="14" height="16" rx="1.8" fill="#28A8EA" />
      <path d="M8 11.4 15 15.5l7-4.1v6.8a1.8 1.8 0 0 1-1.8 1.8H9.8A1.8 1.8 0 0 1 8 18.2v-6.8Z" fill="#0078D4" />
      <rect x="2" y="7" width="11" height="11" rx="1.6" fill="#0364B8" />
      <ellipse cx="7.5" cy="12.5" rx="2.5" ry="3" fill="none" stroke="#fff" strokeWidth="1.5" />
    </svg>
  );
}

export function GmailMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#fff" d="M3 6h18v13H3z" />
      <path
        fill="#4285F4"
        d="M21 19h-2.7V10.4L12 14.9V19H3V7.6c0-1 1.14-1.57 1.95-.98L12 11.8l7.05-5.18c.81-.6 1.95-.02 1.95.98V19z"
      />
      <path fill="#34A853" d="M3 19h2.7v-8.6L3 8.5V19z" />
      <path fill="#EA4335" d="M18.3 19H21V8.5l-2.7 1.9V19z" />
    </svg>
  );
}
