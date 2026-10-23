import { createRoot } from "react-dom/client";
import { PaymentForm } from "../../src/components/billing/PaymentForm";

createRoot(document.getElementById("root")!).render(
  <PaymentForm
    session={{ clientSecret: "cs_test_fixture_secret_000", publishableKey: "pk_test_fixture" }}
    layout="accordion"
    amountAgorot={0}
    payLabel={(amount) => `pay ${amount}`}
    onPaid={() => {}}
    onFallback={() => {
      document.title = "fallback-offered";
    }}
  />,
);
