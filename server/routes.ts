import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { openAIStoryService, IMAGE_STYLES } from "./services/openaiService";
import { geminiImageService } from "./services/geminiService";
import { pdfService } from "./services/pdfService";
import {
  createStoryRequestSchema,
  updatePageRequestSchema,
  generateImageRequestSchema
} from "@shared/schema";
import { z } from "zod";
import * as fs from "fs";
import * as path from "path";

// Predefined image styles for consistent generation
const imageStyles = [
  // 0: traditional_cartoon
  "Style: Classic Western children’s cartoon with dynamic action poses, thick black outlines, and saturated primary colors. Simple, readable shapes with gentle squash-and-stretch; minimal cel shading plus occasional halftone/texture for backgrounds. Clear silhouettes, bold sound/motion cues (whoosh lines, dust puffs). Warm, playful tone; compositions uncluttered and story-first.",
  // 1: anime_kid_style
  "Style: Kid-friendly anime with rounded features, large expressive eyes (soft highlights), and slightly enlarged head/hand proportions (not chibi). Playful, colorful hair with bright edge highlights; clean line art and soft gradients. Add shōnen-style energy cues—speed lines, sparkle accents, wind sweeps—kept gentle and age-appropriate. Warm pastel-leaning palette, tidy backgrounds, light rim light; avoid edgy/adult themes or heavy contrast.",
  // 2: three_d_kid_style
  "Style: Stylized 3D for kids: rounded forms, simplified anatomy, and cozy PBR materials (soft fabric weave, matte wood, gentle skin SSS). Cinematic but friendly lighting with rim light and occasional god rays; mild DOF and SSAO for depth. Emissive glows for magic cues; avoid hyper-real pores or gritty textures. Warm/cool color contrast for drama while keeping a safe, inviting feel.",
  // 3: chibi
  "Style: Ultra-cute chibi with super-deformed proportions: oversized heads, tiny bodies, big sparkling eyes, and simplified features. Thick, rounded outlines with soft line-weight variation; pastel neutrals and gentle gradients. Puffy shapes, blush marks, sticker-like star/heart sparkles, tiny motion lines. Minimal shading, no clutter or heavy contrast—instant readability and maximum adorableness.",
];

import * as os from "os";

export async function registerRoutes(app: Express): Promise<Server> {
  // Static file serving for generated images
  app.get('/api/images/:filename', (req, res) => {
    const filename = req.params.filename;

    // SECURITY: Prevent path traversal attacks by sanitizing filename
    const sanitizedFilename = path.basename(filename);
    if (sanitizedFilename !== filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
      return res.status(400).json({ error: 'Invalid filename' });
    }

    const imagePath = path.join(process.cwd(), 'public', 'generated-images', sanitizedFilename);

    if (fs.existsSync(imagePath)) {
      res.sendFile(imagePath);
    } else {
      res.status(404).json({ error: 'Image not found' });
    }
  });  

  // Create a new story with AI generation
  app.post('/api/stories', async (req, res) => {
    let storyId: string | undefined;
    try {
      const request = createStoryRequestSchema.parse(req.body);
      
      // Get style ID from request, default to 1 (anime) if not provided
      const imageStyleId = request.imageStyleId || 1;

      // Create initial story record
      const story = await storage.createStory({
        title: request.title || "Untitled Story",
        status: "generating",
        totalPages: request.totalPages,
        description: request.prompt,
        imageStyleId: imageStyleId // Store the style ID
      });
      storyId = story.id;

      // Generate story content with OpenAI (now includes style)
      const generatedStory = await openAIStoryService.generateStory({
        prompt: request.prompt,
        totalPages: request.totalPages,
        authorName: request.authorName,
        websiteName: request.websiteName || "StoryForge",
        imageStyleId: imageStyleId // Pass the style ID
      });

      // Update story with title and cover data
      const updatedStory = await storage.updateStory(story.id, {
        title: generatedStory.title,
        status: "complete",
        frontCoverPrompt: generatedStory.frontCover.imagePrompt,
        backCoverPrompt: generatedStory.backCover.imagePrompt,
        backCoverText: generatedStory.backCover.text
      });

      // Create story pages
      const pages = [];
      for (const generatedPage of generatedStory.pages) {
        const page = await storage.createStoryPage({
          storyId: story.id,
          pageNumber: generatedPage.pageNumber,
          text: generatedPage.text,
          imagePrompt: generatedPage.imagePrompt
        });
        pages.push(page);
      }
      console.log(`Created ${pages.length} pages for story ${story.id} with style ${imageStyleId}`);
      
      res.json({
        story: updatedStory,
        pages: pages,
        frontCover: generatedStory.frontCover,
        backCover: generatedStory.backCover
      });

    } catch (error) {
      console.error('Create story error:', error);

      if (storyId) {
        try {
          await storage.updateStory(storyId, { status: "error" });
        } catch (updateError) {
          console.error('Failed to update story status to error:', updateError);
        }
      }

      if (error instanceof z.ZodError) {
        return res.status(400).json({
          error: 'Invalid request data',
          details: error.errors
        });
      }

      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to create story'
      });
    }
  });


  // Get a story with its pages
  app.get('/api/stories/:id', async (req, res) => {
    try {
      const story = await storage.getStory(req.params.id);
      if (!story) {
        return res.status(404).json({ error: 'Story not found' });
      }

      const pages = await storage.getStoryPages(story.id);

      res.json({
        story,
        pages
      });

    } catch (error) {
      console.error('Get story error:', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to get story'
      });
    }
  });

  // Get all stories
  app.get('/api/stories', async (req, res) => {
    try {
      const stories = await storage.getAllStories();
      res.json(stories);
    } catch (error) {
      console.error('Get stories error:', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to get stories'
      });
    }
  });

  // Update a story page
  app.patch('/api/stories/:storyId/pages/:pageId', async (req, res) => {
    try {
      const updates = updatePageRequestSchema.parse(req.body);

      // SECURITY: Verify that the page belongs to the specified story
      const existingPage = await storage.getStoryPage(req.params.pageId);
      if (!existingPage) {
        return res.status(404).json({ error: 'Page not found' });
      }

      if (existingPage.storyId !== req.params.storyId) {
        return res.status(403).json({ error: 'Page does not belong to this story' });
      }

      const updatedPage = await storage.updateStoryPage(req.params.pageId, updates);
      if (!updatedPage) {
        return res.status(404).json({ error: 'Page not found' });
      }

      res.json(updatedPage);

    } catch (error) {
      console.error('Update page error:', error);

      // Return proper status codes for validation errors
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          error: 'Invalid request data',
          details: error.errors
        });
      }

      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to update page'
      });
    }
  });

// Generate image for a single story page (with session management)
app.post('/api/stories/:storyId/pages/:pageId/generate-image', async (req, res) => {
  try {
    const page = await storage.getStoryPage(req.params.pageId);
    if (!page) {
      return res.status(404).json({ error: 'Page not found' });
    }

    if (page.storyId !== req.params.storyId) {
      return res.status(403).json({ error: 'Page does not belong to this story' });
    }

    // Get sessionId from request body if provided
    const { sessionId } = req.body;

    console.log(`Generating image for page ${page.pageNumber} with session: ${sessionId || 'new'}`);

    // Generate image - pass storyId to maintain session per story
    const generatedImage = await geminiImageService.generateImage({
      prompt: page.imagePrompt,
      enhancePrompt: false,
      sessionId: sessionId, // Reuse session if provided
      storyId: req.params.storyId // Track by story
    });

    const updatedPage = await storage.updateStoryPage(page.id, {
      imageUrl: generatedImage.imageUrl
    });

    res.json({
      page: updatedPage,
      imageUrl: generatedImage.imageUrl,
      sessionId: generatedImage.sessionId // Return session ID for subsequent calls
    });

  } catch (error) {
    console.error('Generate image error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to generate image'
    });
  }
});

   // Route to generate all images for a story at once for consistency
  app.post('/api/stories/:storyId/generate-all-images', async (req, res) => {
    try {
      console.log(`Batch generate request for storyId: ${req.params.storyId}`);
      console.log('Request body:', req.body);

      const story = await storage.getStory(req.params.storyId);
      if (!story) {
        return res.status(404).json({ error: 'Story not found' });
      }

      const pages = await storage.getStoryPages(req.params.storyId);
      if (!pages || pages.length === 0) {
        return res.status(404).json({ error: 'No pages found for story' });
      }

      // --- SIMPLIFIED PROMPT CONSTRUCTION ---
      // Since GPT already includes the style in each imagePrompt, we just need to add character consistency
      
      const { characterDescription } = req.body;
      let characterPrefix = "";
      if (characterDescription && characterDescription.trim()) {
        characterPrefix = `MAIN CHARACTER (must appear exactly the same in all images): ${characterDescription.trim()}.`;
        console.log('Character Prefix:', characterPrefix);
      }

      const storyPrefix = `Story: "${story.title}".`;
      console.log('Story Prefix:', storyPrefix);

      // Track session ID across all page generations
      let currentSessionId: string | undefined = undefined;

      // Generate all images
      const updatedPages = [];
      for (const page of pages) {
        if (page.imagePrompt) {
          try {
            // The imagePrompt from GPT already has the style, so we just add character consistency
            const enhancedPrompt = characterDescription 
              ? `${characterPrefix} ${storyPrefix} ${page.imagePrompt}`
              : page.imagePrompt; // Use as-is if no character description

            console.log(`--- Generating image for page ${page.pageNumber} ---`);
            console.log('Final Prompt:', enhancedPrompt);

            // Pass sessionId to reuse the same chat session
            const generatedImage = await geminiImageService.generateImage({
              prompt: enhancedPrompt,
              enhancePrompt: false, // Don't enhance since it's already complete
              sessionId: currentSessionId,
            });

            // Save the session ID for the next iteration
            currentSessionId = generatedImage.sessionId;

            console.log(`Image generated for page ${page.pageNumber}. URL: ${generatedImage.imageUrl}`);
            console.log(`Using session ID: ${currentSessionId}`);

            const updatedPage = await storage.updateStoryPage(page.id, { imageUrl: generatedImage.imageUrl });
            updatedPages.push(updatedPage);
          } catch (pageError) {
            console.error(`Failed to generate image for page ${page.pageNumber}:`, pageError);
            updatedPages.push(page);
          }
        } else {
          console.log(`Skipping page ${page.pageNumber} as it has no image prompt.`);
          updatedPages.push(page);
        }
      }

      // Clean up the session after all images are generated
      if (currentSessionId) {
        geminiImageService.endChatSession(currentSessionId);
        console.log(`Cleaned up chat session: ${currentSessionId}`);
      }

      const result = {
        story: story,
        pages: updatedPages,
        sessionId: currentSessionId, // Return session for future edits
        message: `Generated images for ${updatedPages.filter(p => p?.imageUrl).length} pages with consistent style and character design`
      };

      console.log('Batch generation complete. Sending response.');
      res.json(result);

    } catch (error) {
      console.error('Batch generate images error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to generate images' });
    }
  });

  // // Regenerate image with custom prompt
  // app.post('/api/generate-image', async (req, res) => {
  //   try {
  //     const request = generateImageRequestSchema.parse(req.body);
  //     console.log('Received custom image generation request:', request);

  //     // For custom generation, get style from request or use default
  //     const imageStyleId = request.imageStyleId || 1;
  //     const selectedStyle = Object.values(IMAGE_STYLES).find(s => s.id === imageStyleId) || IMAGE_STYLES.anime_kid;

  //     // Combine style with user's prompt
  //     const finalPrompt = `${selectedStyle.prompt} Scene: ${request.prompt}`;
  //     console.log('Final Prompt for single image:', finalPrompt);

  //     const generatedImage = await geminiImageService.generateImage({
  //       prompt: finalPrompt,
  //       enhancePrompt: false
  //     });

  //     console.log('Custom image generated. Sending response:', generatedImage);
  //     res.json(generatedImage);

  //   } catch (error) {
  //     console.error('Generate custom image error:', error);

  //     if (error instanceof z.ZodError) {
  //       return res.status(400).json({
  //         error: 'Invalid request data',
  //         details: error.errors
  //       });
  //     }

  //     res.status(500).json({
  //       error: error instanceof Error ? error.message : 'Failed to generate image'
  //     });
  //   }
  // });


  // Delete a story
  app.delete('/api/stories/:id', async (req, res) => {
    try {
      // First, get the pages to find associated images
      const pages = await storage.getStoryPages(req.params.id);

      const deleted = await storage.deleteStory(req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: 'Story not found' });
      }

      // After successfully deleting from DB, delete associated images
      for (const page of pages) {
        if (page.imageUrl) {
          try {
            const filename = path.basename(page.imageUrl);
            const imagePath = path.join(process.cwd(), 'public', 'generated-images', filename);
            if (fs.existsSync(imagePath)) {
              fs.unlinkSync(imagePath);
              console.log(`Deleted image: ${imagePath}`);
            }
          } catch (fileError) {
            console.error(`Failed to delete image file for page ${page.id}:`, fileError);
            // Don't block the response for a file deletion error
          }
        }
      }

      res.json({ success: true });

    } catch (error) {
      console.error('Delete story error:', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to delete story'
      });
    }
  });  
  
  
  // Export story as PDF
  app.get('/api/stories/:id/export/pdf', async (req, res) => {
    try {
      const story = await storage.getStory(req.params.id);
      if (!story) {
        return res.status(404).json({ error: 'Story not found' });
      }

      const pages = await storage.getStoryPages(story.id);

      // Generate PDF
      const pdfBuffer = await pdfService.generateStoryPDF(story, pages);

      // Set appropriate headers for PDF download
      const filename = `${story.title.replace(/[^a-zA-Z0-9]/g, '_')}_storybook.pdf`;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', pdfBuffer.length);

      res.send(pdfBuffer);

    } catch (error) {
      console.error('Export PDF error:', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to export story as PDF'
      });
    }
  });


// // Generate cover images (front and back)
// app.post('/api/stories/:storyId/generate-cover-images', async (req, res) => {
//   try {
//     const story = await storage.getStory(req.params.storyId);
//     if (!story) {
//       return res.status(404).json({ error: 'Story not found' });
//     }

//     // Check if story has cover prompts
//     if (!story.frontCoverPrompt || !story.backCoverPrompt) {
//       return res.status(400).json({ 
//         error: 'Story must have cover prompts. Generate covers first.' 
//       });
//     }

//     const { characterDescription } = req.body;

//     // Get the style used for this story (default to anime_kid if not set)
//     const imageStyleId = story.imageStyleId || 1;
//     const selectedStyle = Object.values(IMAGE_STYLES).find(s => s.id === imageStyleId) || IMAGE_STYLES.anime_kid;

//     let characterPrefix = "";
//     if (characterDescription && characterDescription.trim()) {
//       characterPrefix = `MAIN CHARACTER (must appear exactly the same): ${characterDescription.trim()}.`;
//     }

//     const storyPrefix = `Story: "${story.title}".`;

//     // Generate front cover image
//     const frontCoverPrompt = characterDescription 
//       ? `${characterPrefix} ${storyPrefix} ${story.frontCoverPrompt}`
//       : story.frontCoverPrompt;
    
//     console.log('Generating front cover image...');
//     const frontCoverImage = await geminiImageService.generateImage({
//       prompt: frontCoverPrompt,
//       enhancePrompt: false
//     });

//     // Generate back cover image
//     const backCoverPrompt = `${storyPrefix} ${story.backCoverPrompt}`;
    
//     console.log('Generating back cover image...');
//     const backCoverImage = await geminiImageService.generateImage({
//       prompt: backCoverPrompt,
//       enhancePrompt: false,
//       sessionId: frontCoverImage.sessionId
//     });

//     // Clean up session
//     geminiImageService.endChatSession(frontCoverImage.sessionId);

//     // Update story with cover image URLs
//     const updatedStory = await storage.updateStory(story.id, {
//       frontCoverImageUrl: frontCoverImage.imageUrl,
//       backCoverImageUrl: backCoverImage.imageUrl
//     });

//     res.json({
//       story: updatedStory,
//       frontCoverImage: frontCoverImage.imageUrl,
//       backCoverImage: backCoverImage.imageUrl
//       essionId: backCoverImage.sessionId // Return session for future use
//     });

//   } catch (error) {
//     console.error('Generate cover images error:', error);
//     res.status(500).json({
//       error: error instanceof Error ? error.message : 'Failed to generate cover images'
//     });
//   }
// });

// Generate FRONT cover image only
app.post('/api/stories/:storyId/generate-front-cover', async (req, res) => {
  try {
    const story = await storage.getStory(req.params.storyId);
    if (!story || !story.frontCoverPrompt) {
      return res.status(400).json({ error: 'Story or front cover prompt not found' });
    }

    const { characterDescription, sessionId } = req.body;
    
    let characterPrefix = "";
    if (characterDescription?.trim()) {
      characterPrefix = `MAIN CHARACTER (must appear exactly the same): ${characterDescription.trim()}.`;
    }

    const frontCoverPrompt = characterDescription 
      ? `${characterPrefix} Story: "${story.title}". ${story.frontCoverPrompt}`
      : story.frontCoverPrompt;
    
    const frontCoverImage = await geminiImageService.generateImage({
      prompt: frontCoverPrompt,
      enhancePrompt: false,
      sessionId: sessionId,
      storyId: req.params.storyId
    });

    const updatedStory = await storage.updateStory(story.id, {
      frontCoverImageUrl: frontCoverImage.imageUrl
    });

    res.json({
      story: updatedStory,
      frontCoverImage: frontCoverImage.imageUrl,
      sessionId: frontCoverImage.sessionId
    });
  } catch (error) {
    console.error('Generate front cover error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to generate front cover' });
  }
});

// Generate BACK cover image only
app.post('/api/stories/:storyId/generate-back-cover', async (req, res) => {
  try {
    const story = await storage.getStory(req.params.storyId);
    if (!story || !story.backCoverPrompt) {
      return res.status(400).json({ error: 'Story or back cover prompt not found' });
    }

    const { sessionId } = req.body;
    const backCoverPrompt = `Story: "${story.title}". ${story.backCoverPrompt}`;
    
    const backCoverImage = await geminiImageService.generateImage({
      prompt: backCoverPrompt,
      enhancePrompt: false,
      sessionId: sessionId,
      storyId: req.params.storyId
    });

    const updatedStory = await storage.updateStory(story.id, {
      backCoverImageUrl: backCoverImage.imageUrl
    });

    res.json({
      story: updatedStory,
      backCoverImage: backCoverImage.imageUrl,
      sessionId: backCoverImage.sessionId
    });
  } catch (error) {
    console.error('Generate back cover error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to generate back cover' });
  }
});


// Combined API: Generate both cover prompts and images in one call
app.post('/api/stories/:storyId/generate-complete-covers', async (req, res) => {
  try {
    const story = await storage.getStory(req.params.storyId);
    if (!story) {
      return res.status(404).json({ error: 'Story not found' });
    }

    const pages = await storage.getStoryPages(req.params.storyId);
    const { characterDescription, customInstructions } = req.body;

    // Get the style used for this story
    const imageStyleId = story.imageStyleId || 1;
    const selectedStyle = Object.values(IMAGE_STYLES).find(s => s.id === imageStyleId) || IMAGE_STYLES.anime_kid;

    // Step 1: Generate cover prompts with OpenAI
    const storyData = {
      title: story.title,
      targetAge: "4-8 years old",
      pages: pages.map(p => ({
        pageNumber: p.pageNumber,
        text: p.text,
        imagePrompt: p.imagePrompt
      })),
      frontCover: { type: 'front' as const, imagePrompt: '' },
      backCover: { type: 'back' as const, imagePrompt: '' }
    };

    console.log('Generating cover prompts...');
    const { frontCover, backCover } = await openAIStoryService.regenerateCovers(
      storyData, 
      customInstructions,
      imageStyleId // Pass the style ID
    );

    // Step 2: Generate images with Gemini
    let characterPrefix = "";
    if (characterDescription && characterDescription.trim()) {
      characterPrefix = `MAIN CHARACTER (must appear exactly the same): ${characterDescription.trim()}.`;
    }

    const storyPrefix = `Story: "${story.title}".`;

    console.log('Generating front cover image...');
    const frontCoverPrompt = characterDescription
      ? `${characterPrefix} ${storyPrefix} ${frontCover.imagePrompt}`
      : frontCover.imagePrompt;
    
    const frontCoverImage = await geminiImageService.generateImage({
      prompt: frontCoverPrompt,
      enhancePrompt: false
    });

    console.log('Generating back cover image...');
    const backCoverPrompt = `${storyPrefix} ${backCover.imagePrompt}`;
    const backCoverImage = await geminiImageService.generateImage({
      prompt: backCoverPrompt,
      enhancePrompt: false,
      sessionId: frontCoverImage.sessionId
    });

    // Step 3: Update database with all cover data
    const updatedStory = await storage.updateStory(story.id, {
      frontCoverPrompt: frontCover.imagePrompt,
      backCoverPrompt: backCover.imagePrompt,
      backCoverText: backCover.text,
      frontCoverImageUrl: frontCoverImage.imageUrl,
      backCoverImageUrl: backCoverImage.imageUrl
    });

    // Clean up session
    geminiImageService.endChatSession(frontCoverImage.sessionId);

    res.json({
      story: updatedStory,
      frontCover: {
        ...frontCover,
        imageUrl: frontCoverImage.imageUrl
      },
      backCover: {
        ...backCover,
        imageUrl: backCoverImage.imageUrl
      },
      message: 'Successfully generated complete covers for the story'
    });

  } catch (error) {
    console.error('Generate complete covers error:', error);
    res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to generate complete covers'
    });
  }
});


// Get available image styles
  app.get('/api/styles', async (req, res) => {
    try {
      const styles = Object.values(IMAGE_STYLES).map(style => ({
        id: style.id,
        name: style.name,
        description: style.prompt.substring(0, 100) + '...' // Preview of the style
      }));
      res.json(styles);
    } catch (error) {
      console.error('Get styles error:', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Failed to get styles'
      });
    }
  });

  const httpServer = createServer(app);

  return httpServer;
}
