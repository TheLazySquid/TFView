import { $ } from "bun";
import { cp, rm, exists } from "node:fs/promises";
import { zip } from "zip-a-folder";
import { parseArgs } from "node:util";
import { version, author } from "../../package.json";
import resolveNodeFiles from "./resolveNodeFiles";

const args = parseArgs({
    args: process.argv.slice(2),
    options: {
        production: {
            type: "boolean",
            short: "p"
        },
        zip: {
            type: "string",
            short: "z"
        },
        "no-updater": {
            type: "boolean"
        }
    }
});

if(await exists("dist")) {
    console.log("Clearing dist directory...");
    await rm("dist", { recursive: true });
}

if(!await exists("static")) {
    console.log("Building frontend...");
    await $`cd ../frontend && bun run build`.quiet();
}

console.log("Building binary...");

const features = ["COMPILED"];
if(args.values.production) features.push("PRODUCTION");
if(process.platform === "win32") features.push("SYSTRAY");

await Bun.build({
    entrypoints: ["./src/index.ts"],
    minify: true,
    bytecode: true,
    features,
    compile: {
        outfile: "./dist/unpacked/tfview",
        windows: {
            title: "TFView",
            publisher: author,
            version,
            description: "TFView",
            icon: "./resource/icon.ico"
        }
    },
    plugins: [
        resolveNodeFiles()
    ]
});

if(!args.values["no-updater"]) {
    console.log("Compiling updater...");
    await $`cd updater && make`.quiet();
}

console.log("Copying static files...");
await cp("static", "dist/unpacked/static", { recursive: true });

console.log("Copying README.md...");
await cp("../README.md", "dist/unpacked/README.md");
 
if(args.values.zip) {
    console.log("Zipping files...");
    await zip("./dist/unpacked", `./dist/${args.values.zip}.zip`);
}

console.log("Done!");