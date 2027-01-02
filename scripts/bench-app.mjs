/** Runs the app on the benchmark company with "view as" turned on: npm run bench:app */
process.env.AUTH_URL = "http://localhost:3002";
process.env.ENABLE_VIEW_AS = "true";
process.argv = [process.argv[0], "next", "dev", "-p", "3002"];
await import("../node_modules/next/dist/bin/next");
