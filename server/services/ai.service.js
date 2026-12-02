// services/aiService.js
const { GoogleGenerativeAI } = require("@google/generative-ai");
const googleTTS = require("google-tts-api"); 
const axios = require("axios");
const Groq = require("groq-sdk");
const { createClient } = require("@deepgram/sdk");
const Interview = require("../models/interview.model.js")
require("dotenv").config();

class AIService {
	constructor() {
		// 1. Initialize Providers
		this.genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
		this.groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
		this.deepgram = createClient(process.env.DEEPGRAM_API_KEY);

		this.sessions = {};
	}

	getProvider() {
		return process.env.CURRENT_AI_PROVIDER || "GROQ";
	}

	getTTSProvider() {
		return process.env.TTS_PROVIDER || "GOOGLE"; // Default to Free
	}

	// --- SWITCHABLE TTS GENERATOR ---
	async generateAudio(text) {
		const provider = this.getTTSProvider();
		console.log(`🔊 Generating Audio using: ${provider}`);

		if (provider === "DEEPGRAM") {
			return await this.generateDeepgramAudio(text);
		} else if (provider === "GOOGLE") {
			return await this.generateGoogleAudio(text);
		} else {
			// Fallback to Google if typo
			return await this.generateGoogleAudio(text);
		}
	}

	// 1. DEEPGRAM (High Quality - Cost Credits)
	async generateDeepgramAudio(text) {
		try {
			const response = await this.deepgram.speak.request(
				{ text },
				{
					model: "aura-stella-en",
					encoding: "linear16", // Changed to MP3 for consistency
					container: "wav",
				},
			);
			const stream = await response.getStream();
			return await this.streamToBuffer(stream);
		} catch (error) {
			console.error("Deepgram TTS Error:", error);
			throw error;
		}
	}

	async generateGoogleAudio(text) {
		try {
			// Use getAllAudioBase64 to safely handle text longer than 200 characters
			const results = await googleTTS.getAllAudioBase64(text, {
				lang: "en",
				slow: false,
				host: "https://translate.google.com",
				splitPunct: ",.?", // Splits chunks smartly at punctuation
			});

			// Combine all audio chunks into a single Buffer
			const buffers = results.map((res) =>
				Buffer.from(res.base64, "base64"),
			);
			return Buffer.concat(buffers);
		} catch (error) {
			console.error("Google TTS Error:", error);
			throw error;
		}
	}

	async streamToBuffer(stream) {
		const chunks = [];
		for await (const chunk of stream) {
			chunks.push(Buffer.from(chunk));
		}
		return Buffer.concat(chunks);
	}

	async startChat(userId, systemInstruction) {
		const provider = this.getProvider();
		console.log(`🧠 Initializing Chat for ${userId} using ${provider}`);

		// Create a new Interview Document in MongoDB
		const newInterview = new Interview({
			userId: userId,
			messages: [{ role: "system", content: systemInstruction }],
		});
		await newInterview.save(); // Save to DB

		this.sessions = this.sessions || {};

		if (provider === "GEMINI") {
			const model = this.genAI.getGenerativeModel({
				model: process.env.GEMINI_MODEL,
			});

			const chat = model.startChat({
				history: [{ role: "user", parts: [{ text: systemInstruction }] }],
			});

			// Dummy message to "warm up" the conversation
			const result = await chat.sendMessage(
				"I am ready. Please start the interview with a professional introduction (1 sentence) and then ask the first question based on my resume.",
			);

			const text = result.response.text();

			// Save AI's first message to DB
			newInterview.messages.push({ role: "ai", content: text });
			await newInterview.save();

			// Store chat object in memory (Gemini needs this object to keep context)
			// But we ALSO store the ID so we can find the DB record later
			this.sessions = this.sessions || {};
			this.sessions[userId] = {
				type: "GEMINI",
				chat: chat,
				dbId: newInterview._id,
			};

			return text;
		} else if (provider === "GROQ") {
			// For Groq, we rely purely on DB history + In-memory array
			this.sessions = this.sessions || {};
			this.sessions[userId] = {
				type: "GROQ",
				dbId: newInterview._id,
				history: [
					{ role: "system", content: systemInstruction },
					{ role: "user", content: "I am ready. Ask the first question." },
				],
			};

			return await this.generateGroqResponse(userId);
		}
	}

	// 2. SEND MESSAGE (Update DB Entry)
	async sendMessage(userId, userMessage) {
		if (!this.sessions || !this.sessions[userId]) {
			throw new Error(
				"No active session found. Please restart the interview via Postman.",
			);
		}
		const session = this.sessions[userId];

		// A. Save User Message to DB
		await Interview.findByIdAndUpdate(session.dbId, {
			$push: { messages: { role: "user", content: userMessage } },
		});

		let aiResponse = "";

		if (session.type === "GEMINI") {
			const result = await session.chat.sendMessage(userMessage);
			aiResponse = result.response.text();
		} else if (session.type === "GROQ") {
			session.history.push({ role: "user", content: userMessage });
			aiResponse = await this.generateGroqResponse(userId);
		}

		// B. Save AI Response to DB
		await Interview.findByIdAndUpdate(session.dbId, {
			$push: { messages: { role: "ai", content: aiResponse } },
		});

		return aiResponse;
	}

	async generateGroqResponse(userId) {
		const session = this.sessions[userId];

		const completion = await this.groq.chat.completions.create({
			messages: session.history,
			model: process.env.GROQ_MODEL,
			temperature: 0.6,
		});

		const answer = completion.choices[0]?.message?.content || "";
		session.history.push({ role: "assistant", content: answer });

		return answer;
	}

	async generateFeedback(interviewId) {
		const interview = await Interview.findById(interviewId);
		if (!interview) throw new Error("Interview not found");

		// 1. Check for "Too Short" Interview
		const userMessages = interview.messages.filter(
			(m) => m.role === "user",
		);
		if (userMessages.length < 1) {
			const poorScore = {
				overallScore: 0,
				technicalAccuracy: 0,
				communicationSkills: 0,
				strengths: ["None"],
				weaknesses: ["Interview was too short to evaluate."],
				improvementTips: "Please complete a full interview session.",
				generatedAt: new Date(),
			};
			interview.feedback = poorScore;
			interview.status = "completed";
			await interview.save();
			return poorScore;
		}

		const conversationText = interview.messages
			.map((m) => `${m.role.toUpperCase()}: ${m.content}`)
			.join("\n");

		const systemPrompt = `
You are a strict Senior Technical Recruiter.
TRANSCRIPT:
${conversationText}

GRADING RULES:
1. Ignore the Resume content for grading. Grade ONLY the User's answers in the transcript.
2. DEMO MODE: Do not penalize the user if the interview only contains 1 or 2 questions. Grade the technical accuracy and communication of the provided answers fairly based on the scales below.

3. TECHNICAL ACCURACY & OVERALL SCORE RUBRIC (1-10 Scale):
   - 1-2 Marks: (0% - 20% correct) Completely incorrect, irrelevant, or the user only said "Hello" or generic phrases.
   - 3-4 Marks: (21% - 49% correct) Poor understanding. The user mentions some correct keywords, but the core logic or explanation is fundamentally flawed.
   - 5-6 Marks: (50% - 69% correct) Average/Partial. The answer is partially correct but lacks depth. (e.g., If the answer is about 60% correct, award 5 marks).
   - 7-8 Marks: (70% - 89% correct) Good. The core logic is correct, but there are minor omissions, slight inaccuracies, or unhandled edge cases. 
   - 9-10 Marks: (90% - 100% correct) Excellent. A flawless, comprehensive, and highly optimized answer.

4. COMMUNICATION SKILLS RUBRIC (1-10 Scale):
   - 1-2 Marks: Incoherent, heavily fragmented, or non-communicative.
   - 3-4 Marks: Hard to follow, lacks structure, or heavily repetitive.
   - 5-6 Marks: Understandable, but lacks a professional tone or conciseness.
   - 7-8 Marks: Clear, well-structured, and easy to follow.
   - 9-10 Marks: Highly articulate, structured (e.g., using the STAR method naturally), concise, and confident.

OUTPUT JSON:
{
    "overallScore": 0,
    "technicalAccuracy": 0,
    "communicationSkills": 0,
    "strengths": [],
    "weaknesses": [],
    "improvementTips": ""
}
`;

		let feedbackJson = {};

		// We use the same provider logic
		if (this.getProvider() === "GEMINI") {
			const model = this.genAI.getGenerativeModel({
				model: process.env.GEMINI_MODEL,
			});
			const result = await model.generateContent(systemPrompt);
			const text = result.response.text();
			// Clean up markdown formatting if Gemini adds it
			const jsonString = text
				.replace(/```json/g, "")
				.replace(/```/g, "")
				.trim();
			feedbackJson = JSON.parse(jsonString);
		} else if (this.getProvider() === "GROQ") {
			const completion = await this.groq.chat.completions.create({
				messages: [
					{ role: "system", content: systemPrompt },
					{ role: "user", content: "Generate Report" },
				],
				model: process.env.GROQ_MODEL,
				// specific instruction to ensure JSON
				response_format: { type: "json_object" },
			});
			feedbackJson = JSON.parse(completion.choices[0].message.content);
		}

		// Save to DB
		interview.feedback = {
			...feedbackJson,
			generatedAt: new Date(),
		};
		interview.status = "completed";
		await interview.save();

		return interview.feedback;
	}

	// Add this helper method to your AIService class:
	async generateFeedbackForUser(userId) {
		if (!this.sessions[userId]) {
			throw new Error("No active session found");
		}
		const dbId = this.sessions[userId].dbId; // Get the saved Mongo ID
		return await this.generateFeedback(dbId);
	}
}

// Export as a Singleton (New instance created immediately)
module.exports = new AIService();
