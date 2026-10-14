import { createRoot } from "react-dom/client";
import BakeoffReviewPage from "../../src/app/ops/asr-bakeoff/[run]/page";

// The page is an async server component: rendered once here, as Next would.
const page = await BakeoffReviewPage({ params: Promise.resolve({ run: "01JRUNTESTRUNTESTRUNTEST00" }) });
createRoot(document.getElementById("root")!).render(page);
