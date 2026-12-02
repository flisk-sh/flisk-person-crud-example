import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Express } from "express";
import type { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Person } from "../src/person";

vi.mock("amqplib", () => ({
	default: {
		connect: async () => ({
			createChannel: async () => ({
				assertQueue: async () => {},
				sendToQueue: () => true,
			}),
			on: () => {},
		}),
	},
}));

vi.mock("ioredis", () => ({
	Redis: class {
		private cache = new Map<string, string>();
		on() {}
		async get(key: string) {
			return this.cache.get(key) ?? null;
		}
		async set(key: string, value: string) {
			this.cache.set(key, value);
		}
		async del(key: string) {
			return Number(this.cache.delete(key));
		}
	},
}));

vi.mock("mongodb", async (importOriginal) => {
	const mongodb = await importOriginal<typeof import("mongodb")>();
	const records = new Map<string, Person & { _id: ObjectId }>();
	return {
		...mongodb,
		MongoClient: class {
			db() {
				return {
					collection: () => ({
						find: () => ({
							sort: () => ({ toArray: async () => [...records.values()] }),
						}),
						insertOne: async (person: Person) => {
							const _id = new mongodb.ObjectId();
							records.set(_id.toHexString(), { ...person, _id });
							return { insertedId: _id };
						},
						findOneAndReplace: async (
							{ _id }: { _id: ObjectId },
							person: Person,
						) => {
							const key = _id.toHexString();
							if (!records.has(key)) return null;
							const updated = { ...person, _id };
							records.set(key, updated);
							return updated;
						},
						findOneAndDelete: async ({ _id }: { _id: ObjectId }) => {
							const key = _id.toHexString();
							const previous = records.get(key);
							records.delete(key);
							return previous ?? null;
						},
					}),
				};
			}
			async connect() {}
		},
	};
});

let server: Server;
let baseUrl: string;

beforeAll(async () => {
	const listen = vi
		.spyOn(express.application, "listen")
		.mockImplementation(function (this: Express) {
			server = createServer(this);
			return server;
		});
	try {
		await import("../src/index");
	} finally {
		listen.mockRestore();
	}
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject).listen(0, "127.0.0.1", resolve);
	});
	baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	if (server?.listening) {
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
	}
});

function putBody(body: object): RequestInit {
	return {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	};
}

it("invalidates the cached list after create, update, and delete", async () => {
	const listUrl = `${baseUrl}/persons`;
	const expectList = async (cache: "HIT" | "MISS", people: object[]) => {
		const response = await fetch(listUrl);
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Cache")).toBe(cache);
		expect(await response.json()).toEqual(people);
	};
	await expectList("MISS", []);
	await expectList("HIT", []);
	const person = { name: "Ada", email: "ada@example.com" };
	const post = await fetch(listUrl, { ...putBody(person), method: "POST" });
	expect(post.status).toBe(201);
	const { _id } = (await post.json()) as { _id: string };
	await expectList("MISS", [{ ...person, _id }]);
	await expectList("HIT", [{ ...person, _id }]);
	const updated = { ...person, name: "Ada Lovelace" };
	const itemUrl = `${listUrl}/${_id}`;
	const put = await fetch(itemUrl, putBody(updated));
	expect(put.status).toBe(200);
	await expectList("MISS", [{ ...updated, _id }]);
	await expectList("HIT", [{ ...updated, _id }]);
	const remove = await fetch(itemUrl, { method: "DELETE" });
	expect(remove.status).toBe(204);
	await expectList("MISS", []);
});

describe("person item route IDs", () => {
	it.each(["GET", "PUT", "DELETE"])(
		"%s rejects a malformed ID",
		async (method) => {
			const response = await fetch(
				`${baseUrl}/persons/not-an-id`,
				method === "PUT"
					? putBody({ name: "Ada", email: "ada@example.com" })
					: { method },
			);
			expect(response.status).toBe(404);
			expect(await response.json()).toEqual({ error: "person not found" });
		},
	);

	it("PUT rejects a malformed ID before validating the body", async () => {
		const response = await fetch(`${baseUrl}/persons/not-an-id`, putBody({}));
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "person not found" });
	});

	it("PUT still validates the body when the ID is valid", async () => {
		const response = await fetch(
			`${baseUrl}/persons/507f1f77bcf86cd799439011`,
			putBody({}),
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "name is required" });
	});
});
