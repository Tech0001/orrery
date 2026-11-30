import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { orreryHome, passwordHome, systemPasswordHome } from "../../src/agent/home.ts";
import { DEFAULT_CONFIG_PATH, defaultConfigPath, loadConfig } from "../../src/agent/config.ts";
import { newConfigText, userConfigPath } from "../../src/agent/config-edit.ts";
import { parseConfig } from "../../src/agent/config.ts";
import { tempDir } from "./support.ts";

describe("Orrery's home", () => {
	it("is ~/.orrery unless ORRERY_HOME moves it, with ~ expanded", () => {
		const home = tempDir("orrery-home-");
		expect(orreryHome({ HOME: home })).toBe(join(home, ".orrery"));
		expect(orreryHome({ HOME: home, ORRERY_HOME: "/srv/orrery" })).toBe("/srv/orrery");
		expect(orreryHome({ HOME: home, ORRERY_HOME: "~/elsewhere" })).toBe(join(home, "elsewhere"));
	});

	it("refuses a relative ORRERY_HOME instead of resolving it against the current folder", () => {
		expect(() => orreryHome({ HOME: "/h", ORRERY_HOME: "orrery-data" })).toThrow(/ORRERY_HOME must be an absolute path/);
	});
});

describe("finding the config", () => {
	it("prefers ORRERY_CONFIG, then the home's config, then the server path, and ignores the old folders", () => {
		const home = tempDir("orrery-home-");
		const env = { HOME: home };
		mkdirSync(join(home, ".config", "orrery"), { recursive: true });
		writeFileSync(join(home, ".config", "orrery", "config.toml"), "");
		expect(defaultConfigPath(env)).toBe(DEFAULT_CONFIG_PATH);
		mkdirSync(join(home, ".orrery"), { recursive: true });
		writeFileSync(join(home, ".orrery", "config.toml"), "");
		expect(defaultConfigPath(env)).toBe(join(home, ".orrery", "config.toml"));
		expect(defaultConfigPath({ ...env, ORRERY_CONFIG: "/x/c.toml" })).toBe("/x/c.toml");
	});

	// Root opens any folder, so a closed one can't be made for it.
	it.skipIf(process.getuid?.() === 0)("passes over a server config closed to this user: a new config goes in the home, not where it can't write", () => {
		const home = tempDir("orrery-home-");
		const env = { HOME: home };
		const mine = join(home, ".orrery", "config.toml");
		const server = join(tempDir("orrery-etc-"), "orrery");
		// None there: the server path, where Orrery says it looks.
		expect(defaultConfigPath(env, join(server, "config.toml"))).toBe(join(server, "config.toml"));
		mkdirSync(server);
		writeFileSync(join(server, "config.toml"), "");
		// There and readable: the server's.
		expect(defaultConfigPath(env, join(server, "config.toml"))).toBe(join(server, "config.toml"));
		// There, in a folder this user may not open (root's and another group's, mode 750): the home's.
		chmodSync(server, 0o000);
		try {
			expect(defaultConfigPath(env, join(server, "config.toml"))).toBe(mine);
			// A file of its own this user may not read is passed over too.
			chmodSync(server, 0o755);
			chmodSync(join(server, "config.toml"), 0o000);
			expect(defaultConfigPath(env, join(server, "config.toml"))).toBe(mine);
		} finally {
			chmodSync(server, 0o755);
			chmodSync(join(server, "config.toml"), 0o644);
		}
		// Not there yet: the command says where Orrery looks, as with no server config at all.
		vi.stubEnv("HOME", home);
		vi.stubEnv("ORRERY_CONFIG", "");
		vi.stubEnv("ORRERY_HOME", "");
		try {
			expect(() => loadConfig(mine)).toThrow(`no Orrery config at ${mine}; run orrery to set one up`);
			expect(() => loadConfig(join(home, "other.toml"))).toThrow(/ENOENT/);
		} finally {
			vi.unstubAllEnvs();
		}
		// The home's own config, once there, comes first as before.
		mkdirSync(join(home, ".orrery"));
		writeFileSync(mine, "");
		expect(defaultConfigPath(env, join(server, "config.toml"))).toBe(mine);
	});

	it("puts a new config in the home, and a new config keeps its data beside it", () => {
		const home = tempDir("orrery-home-");
		expect(userConfigPath({ HOME: home })).toBe(join(home, ".orrery", "config.toml"));
		expect(newConfigText()).not.toMatch(/data_dir/);
		expect(parseConfig(newConfigText(), join(home, ".orrery")).dataDir).toBe(join(home, ".orrery"));
		expect(newConfigText("/srv/memory")).toMatch(/^data_dir = "\/srv\/memory"$/m);
	});
});

describe("the password database's home", () => {
	it("is this user's record in the system, never $HOME (the test run's HOME is a scratch folder)", () => {
		const home = passwordHome();
		expect(home !== undefined && isAbsolute(home)).toBe(true);
		expect(home).not.toBe(process.env.HOME);
		// Read without Node's userInfo, as under Bun, whose userInfo().homedir is $HOME: the same record.
		if (process.platform === "linux" || process.platform === "darwin") expect(systemPasswordHome()).toBe(home);
		if (process.versions.bun === undefined) expect(home).toBe(userInfo().homedir);
	});

	it("Linux: the uid's line in /etc/passwd, else getent's (NSS), each by its full path", () => {
		const passwd = "root:x:0:0:root:/root:/bin/bash\nu:x:1000:1000:U Person,,,:/home/u:/bin/bash\nshadow:x:1000:1000::/home/shadow:/bin/sh\n";
		const asked: string[][] = [];
		const run = (program: string, args: readonly string[]) => (asked.push([program, ...args]), args[1] === "1001" ? "n:*:1001:1001:N:/home/n:/usr/bin/zsh\n" : undefined);
		const there = (...files: string[]) => (file: string) => files.includes(file);
		const linux = (uid: number, exists = there("/usr/bin/getent", "/bin/getent")) => systemPasswordHome({ uid, platform: "linux", read: () => passwd, run, exists });
		// The first line for the uid, as getpwuid gives it.
		expect(linux(1000)).toBe("/home/u");
		expect(asked).toEqual([]);
		expect(linux(1001)).toBe("/home/n");
		expect(asked).toEqual([["/usr/bin/getent", "passwd", "1001"]]);
		// Neither knows it: none (the caller fails closed), with getent asked once: /bin/getent only when /usr/bin's isn't there.
		expect(linux(1002)).toBeUndefined();
		expect(asked).toEqual([["/usr/bin/getent", "passwd", "1001"], ["/usr/bin/getent", "passwd", "1002"]]);
		expect(linux(1001, there("/bin/getent"))).toBe("/home/n");
		expect(asked.at(-1)).toEqual(["/bin/getent", "passwd", "1001"]);
		expect(linux(1001, there())).toBeUndefined();
		expect(asked).toHaveLength(3);
		// No /etc/passwd to read.
		expect(systemPasswordHome({ uid: 1001, platform: "linux", read: () => { throw new Error("EACCES"); }, run, exists: there("/usr/bin/getent") })).toBe("/home/n");
		// A home that is no absolute path, or a line that is no record: none.
		expect(systemPasswordHome({ uid: 7, platform: "linux", read: () => "x:x:7:7::home/x:/bin/sh\n7:7\n", run: () => undefined })).toBeUndefined();
	});

	it("macOS: id -P's record of this user (Directory Services), checked against the uid", () => {
		const asked: string[][] = [];
		const record = "u:********:501:20::0:0:U Person:/Users/u:/bin/zsh\n";
		const run = (program: string, args: readonly string[]) => (asked.push([program, ...args]), record);
		expect(systemPasswordHome({ uid: 501, platform: "darwin", read: () => "", run })).toBe("/Users/u");
		expect(asked).toEqual([["/usr/bin/id", "-P"]]);
		expect(systemPasswordHome({ uid: 502, platform: "darwin", read: () => "", run })).toBeUndefined();
		expect(systemPasswordHome({ uid: 501, platform: "darwin", read: () => "", run: () => undefined })).toBeUndefined();
		// Elsewhere: none.
		expect(systemPasswordHome({ uid: 501, platform: "win32", read: () => "", run })).toBeUndefined();
	});
});
