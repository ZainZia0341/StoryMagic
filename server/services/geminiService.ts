import * as path from "path";
import * as fs from "fs";
import { GoogleGenAI, Modality } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || "" });

export interface ImageGenerationRequest {
  prompt: string;
  enhancePrompt?: boolean;
  sessionId?: string;
  previousImagePath?: string;
  storyId?: string; // Track which story this belongs to
}

export interface GeneratedImage {
  imageUrl: string;
  prompt: string;
  sessionId: string;
}

interface ImageHistoryItem {
  path: string;
  timestamp: number;
}

/**
 * Manages persistent chat sessions with limited image history
 */
class ChatSessionManager {
  private sessions: Map<string, any> = new Map();
  private sessionTimeout = 30 * 60 * 1000; // 30 minutes
  private sessionTimestamps: Map<string, number> = new Map();
  private sessionImageHistory: Map<string, ImageHistoryItem[]> = new Map(); // Track images per session
  private readonly MAX_IMAGES_IN_CONTEXT = 4; // Keep only last 4 images

  /**
   * Get or create a chat session
   */
  getOrCreateSession(sessionId?: string, storyId?: string): { session: any; id: string } {
    this.cleanupExpiredSessions();

    if (sessionId && this.sessions.has(sessionId)) {
      const session = this.sessions.get(sessionId)!;
      this.sessionTimestamps.set(sessionId, Date.now());
      console.log(`Reusing existing chat session: ${sessionId}`);
      return { session, id: sessionId };
    }

    // Create new session (with optional storyId for tracking)
    const newSessionId = this.generateSessionId(storyId);
    const session = ai.chats.create({
      model: "gemini-2.5-flash-image-preview",
      config: {
        responseModalities: [Modality.TEXT, Modality.IMAGE],
      },
    });

    this.sessions.set(newSessionId, session);
    this.sessionTimestamps.set(newSessionId, Date.now());
    this.sessionImageHistory.set(newSessionId, []); // Initialize empty history
    console.log(`Created new chat session: ${newSessionId}`);
    
    return { session, id: newSessionId };
  }

  /**
   * Add an image to session history (maintains only last N images)
   */
  addImageToHistory(sessionId: string, imagePath: string): void {
    if (!this.sessionImageHistory.has(sessionId)) {
      this.sessionImageHistory.set(sessionId, []);
    }

    const history = this.sessionImageHistory.get(sessionId)!;
    history.push({ path: imagePath, timestamp: Date.now() });

    // Keep only the last MAX_IMAGES_IN_CONTEXT images
    if (history.length > this.MAX_IMAGES_IN_CONTEXT) {
      const removed = history.shift(); // Remove oldest
      console.log(`Removed old image from context: ${removed?.path}`);
    }

    console.log(`Session ${sessionId} now has ${history.length} images in context`);
  }

  /**
   * Get recent images for a session (for manual history management)
   */
  getRecentImages(sessionId: string): string[] {
    const history = this.sessionImageHistory.get(sessionId) || [];
    return history.map(item => item.path);
  }

  /**
   * Delete a specific session
   */
  deleteSession(sessionId: string): boolean {
    console.log(`Deleting chat session: ${sessionId}`);
    this.sessionTimestamps.delete(sessionId);
    this.sessionImageHistory.delete(sessionId);
    return this.sessions.delete(sessionId);
  }

  /**
   * Clean up expired sessions
   */
  private cleanupExpiredSessions(): void {
    const now = Date.now();
    const expiredSessions: string[] = [];

    this.sessionTimestamps.forEach((timestamp, sessionId) => {
      if (now - timestamp > this.sessionTimeout) {
        expiredSessions.push(sessionId);
      }
    });

    expiredSessions.forEach(sessionId => {
      console.log(`Cleaning up expired session: ${sessionId}`);
      this.sessions.delete(sessionId);
      this.sessionTimestamps.delete(sessionId);
      this.sessionImageHistory.delete(sessionId);
    });
  }

  /**
   * Generate unique session ID
   */
  private generateSessionId(storyId?: string): string {
    const base = `chat_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    return storyId ? `${base}_story_${storyId}` : base;
  }

  /**
   * Get session count (for debugging)
   */
  getActiveSessionCount(): number {
    return this.sessions.size;
  }
}

// Singleton instance
const sessionManager = new ChatSessionManager();

export class GeminiImageService {
  /**
   * Generate or edit an image with persistent chat session
   */
  async generateImage(request: ImageGenerationRequest): Promise<GeneratedImage> {
    const { prompt, enhancePrompt = true, sessionId, previousImagePath, storyId } = request;
    
    // Get or create chat session
    const { session, id } = sessionManager.getOrCreateSession(sessionId, storyId);
    
    // Enhance the prompt if needed
    const enhancedPrompt = enhancePrompt ? this.enhanceImagePrompt(prompt) : prompt;
    
    try {
      const tempDir = path.join(process.cwd(), 'public', 'generated-images');
      if (!fs.existsSync(tempDir)) {
        fs.mkdirSync(tempDir, { recursive: true });
      }

      const fileName = `story-image-${Date.now()}.png`;
      const imagePath = path.join(tempDir, fileName);

      // Build message parts - only text for now
      const messageParts: any[] = [{ text: enhancedPrompt }];

      // If editing an existing image, include it
      if (previousImagePath && fs.existsSync(previousImagePath)) {
        const imageData = fs.readFileSync(previousImagePath);
        const base64Image = imageData.toString('base64');
        messageParts.push({
          inlineData: {
            mimeType: "image/png",
            data: base64Image,
          },
        });
        console.log(`Including previous image in chat: ${previousImagePath}`);
      }

      // Send message through the chat session
      const response = await session.sendMessage({ message: messageParts });

      const candidates = response.candidates;
      if (!candidates || candidates.length === 0) {
        throw new Error("No image generated from Gemini");
      }

      const content = candidates[0].content;
      if (!content || !content.parts) {
        throw new Error("No content parts in Gemini response");
      }

      let imageGenerated = false;
      for (const part of content.parts) {
        if (part.inlineData && part.inlineData.data) {
          const imageData = Buffer.from(part.inlineData.data, "base64");
          fs.writeFileSync(imagePath, imageData);
          imageGenerated = true;
          console.log(`Story image saved as ${imagePath}`);
          
          // Add to session history (automatically maintains last 4)
          sessionManager.addImageToHistory(id, imagePath);
          break;
        }
      }

      if (!imageGenerated) {
        throw new Error("No image data found in Gemini response");
      }

      return {
        imageUrl: `/api/images/${fileName}`,
        prompt: enhancedPrompt,
        sessionId: id,
      };

    } catch (error) {
      console.error("Gemini image generation error:", error);
      throw new Error(`Failed to generate image: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  private enhanceImagePrompt(originalPrompt: string): string {
    const enhancements = [
      "Colorful children's book illustration style",
      "warm and inviting atmosphere",
      "soft lighting",
      "friendly and approachable characters",
      "bright cheerful colors",
      "detailed but not overwhelming",
      "age-appropriate and magical",
      "high quality digital art"
    ];

    const hasBookStyle = originalPrompt.toLowerCase().includes('children\'s book') || 
                        originalPrompt.toLowerCase().includes('storybook') ||
                        originalPrompt.toLowerCase().includes('illustration');

    if (hasBookStyle) {
      return `${originalPrompt}, ${enhancements.slice(1).join(', ')}`;
    } else {
      return `${originalPrompt}, ${enhancements.join(', ')}`;
    }
  }

  /**
   * Regenerate/edit an image using chat session
   */
  async regenerateImage(
    originalPrompt: string, 
    customInstructions?: string,
    sessionId?: string,
    previousImagePath?: string,
    storyId?: string
  ): Promise<GeneratedImage> {
    let modifiedPrompt = originalPrompt;
    
    if (customInstructions) {
      modifiedPrompt = customInstructions;
    }

    return this.generateImage({ 
      prompt: modifiedPrompt, 
      enhancePrompt: !customInstructions,
      sessionId,
      previousImagePath,
      storyId
    });
  }

  /**
   * End a chat session (cleanup)
   */
  endChatSession(sessionId: string): boolean {
    return sessionManager.deleteSession(sessionId);
  }

  /**
   * Get active session count (for monitoring)
   */
  getActiveSessionCount(): number {
    return sessionManager.getActiveSessionCount();
  }

  /**
   * Get recent images in a session (for debugging)
   */
  getSessionImageHistory(sessionId: string): string[] {
    return sessionManager.getRecentImages(sessionId);
  }
}

export const geminiImageService = new GeminiImageService();