# Compact WhatsApp summary

Enable `WHATSAPP_TEMPLATE_COMPACT_SUMMARY=wiss_meeting_summary_v3` only after Meta approves all four Hebrew templates in `compact-summary-templates.json` (`_0` through `_3`). Each suffix is the number of nonempty, deduplicated key points. Body variables: meeting title, each point, then open action count. The separate URL button parameter remains the private meeting ID.

The preview omits greeting, participant list and repeated overview. It preserves the full summary in the meeting page. Points are limited to 80 characters, title to 55. Empty points produce no filler. The existing rich/legacy paths remain active until the compact family is enabled; removing the new environment variable rolls back formatting. No delivery is replayed by this release.
