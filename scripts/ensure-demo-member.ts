import { ensureDemoMember } from "../src/lib/demo";

ensureDemoMember().then(
  () => {
    console.log("Demo user is a member of the demo organization.");
    process.exit(0);
  },
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
