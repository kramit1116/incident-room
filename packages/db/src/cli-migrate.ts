import { migrate } from "./migrate";

const url = process.env.ADMIN_URL;
if (!url) throw new Error("ADMIN_URL is required");
await migrate(url).then(
  () => console.log("schema created"),
  (e: Error) => {
    if (/already exists/.test(e.message)) console.log("schema already there");
    else throw e;
  },
);
