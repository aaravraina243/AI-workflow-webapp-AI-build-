const { GoogleGenerativeAI } = require("@google/generative-ai");
require("dotenv").config();

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// Standard text completion
async function callGemini(prompt, systemInstruction = "You are a professional AI assistant.") {
  try {
    const model = genAI.getGenerativeModel({ 
      model: "gemini-3.5-flash", 
      systemInstruction 
    });

    const result = await model.generateContent(prompt);
    return result.response.text();
  } catch (error) {
    console.error("Gemini API Error:", error.message);
    throw error;
  }
}

// JSON completion using native JSON mode
async function callGeminiJSON(prompt, systemInstruction = "Return valid json only.") {
  try {
    const model = genAI.getGenerativeModel({ 
      model: "gemini-3.5-flash",
      systemInstruction,
      generationConfig: { responseMimeType: "application/json" }
    });

    const result = await model.generateContent(prompt);
    const text = result.response.text();
    
    return JSON.parse(text);
  } catch (error) {
    console.error("Gemini JSON Error:", error.message);
    throw error;
  }
}

module.exports = { callGemini, callGeminiJSON };