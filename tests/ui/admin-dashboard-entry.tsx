import { createRoot } from "react-dom/client";
import AdminDashboard from "../../src/app/admin/AdminDashboard";

createRoot(document.getElementById("root")!).render(<AdminDashboard adminEmail="admin@wiss.co.il" />);
