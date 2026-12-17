/**
 * Agents
 *
 * Spawn another agent in its own session, send it a user message, await its
 * result, and stop it. Each agent is a full AgentSession with a normal session
 * file on disk and its own extension runtime. `session.agents` exposes the same
 * operations to hosts that the model reaches through the agent tools.
 *
 * Run with: node --experimental-strip-types examples/sdk/15-agents.ts
 */

import { createAgentSession } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession();

const unsubscribe = session.agents.subscribe((event) => {
	if (event.type === "spawned" || event.type === "updated" || event.type === "stopped") {
		console.log(`[${event.type}] ${event.agent.name} (${event.agent.status})`);
	}
});

try {
	// Spawn idle, then send work as a user message into the child chat.
	const scout = await session.agents.spawn({ name: "scout" });
	console.log("Spawned:", scout.name, scout.model, scout.sessionFile);

	const delivery = await session.agents.send("scout", "List the files in this directory and summarize them.");
	console.log("Sent:", delivery.disposition);

	// Awaiting returns the final message and counts as delivery for pending reports.
	const result = await session.agents.await("scout");
	console.log("Result:", result.outcome, result.text);

	for (const agent of session.agents.list()) {
		console.log(`${agent.name}: ${agent.status} (${agent.sessionFile ?? "in-memory"})`);
	}

	// Stop aborts the run, disposes the session, and keeps the transcript file on disk.
	await session.agents.stop("scout");
} finally {
	unsubscribe();
	session.dispose();
}
