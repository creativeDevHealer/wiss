import { Landing } from "@/components/landing/Landing";

/** Public marketing preview; also serves the main marketing domain. */
export default function WelcomePage() {
  return <Landing redirectSignedIn={false} />;
}
