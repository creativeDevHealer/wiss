// webhooks/meetstream/audio -> src/lib/server/api/meetstream-audio.ts
import { POST_meetstreamAudio } from "@/lib/server/api/meetstream-audio";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export { POST_meetstreamAudio as POST };
