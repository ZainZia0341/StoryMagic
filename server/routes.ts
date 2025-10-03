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

export async function registerRoutes(app: Express): Promise<Server> {

// Create a new story with AI generation
  app.post('/api/stories', async (req, res) => {
    let storyId: string | undefined;
    try {
      const request = createStoryRequestSchema.parse(req.body);

      // Extract userId from authorization token
      let userId: string;
      try {
        userId = extractUserIdFromToken(req.headers.authorization);
      } catch (tokenError) {
        console.error('Token extraction error:', tokenError);
        return res.status(401).json({ error: tokenError instanceof Error ? tokenError.message : 'Invalid token' });
      }

      // Get style ID from request, default to 1 (anime) if not provided
      const imageStyleId = request.imageStyleId || 0;

      const { v4: uuidv4 } = await import('uuid');
      storyId = uuidv4();

      // Generate story content with OpenAI (includes style)
      const generatedStory = await openAIStoryService.generateStory({
        prompt: request.prompt,
        totalPages: request.totalPages,
        authorName: request.authorName,
        websiteName: request.websiteName || "StoryForge",
        imageStyleId: imageStyleId
      });

      // Create page IDs mapping for DynamoDB
      const pageIdsMapping = [];
      for (const generatedPage of generatedStory.pages) {
        const { v4: uuidv4 } = await import('uuid');
        const pageId = uuidv4();
        pageIdsMapping.push({
          pageNumber: generatedPage.pageNumber,
          pageId: pageId
        });
      }

      console.log(`Creating story ${storyId} with ${pageIdsMapping.length} pages and style ${imageStyleId}`);

      // Persist to DynamoDB
      await persistGeneratedStory(
        generatedStory,
        userId,
        {
          storyId: storyId,
          authorizationHeader: req.headers.authorization,
          pageIdsMapping,
        }
      );

      res.json({
        story: story, // need to pass story here
        pages: pages, // need to pass pages here
        storyId,
        frontCover: generatedStory.frontCover,
        backCover: generatedStory.backCover
      });

    } catch (error) {
      console.error('Create story error:', error);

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

  // // Get a story with its pages
  // app.get('/api/stories/:id', async (req, res) => {
  //   try {
  //     const story = await storage.getStory(req.params.id);
  //     if (!story) {
  //       return res.status(404).json({ error: 'Story not found' });
  //     }

  //     const pages = await storage.getStoryPages(story.id);

  //     res.json({
  //       story,
  //       pages
  //     });

  //   } catch (error) {
  //     console.error('Get story error:', error);
  //     res.status(500).json({
  //       error: error instanceof Error ? error.message : 'Failed to get story'
  //     });
  //   }
  // });

  // // Get all stories
  // app.get('/api/stories', async (req, res) => {
  //   try {
  //     const stories = await storage.getAllStories();
  //     res.json(stories);
  //   } catch (error) {
  //     console.error('Get stories error:', error);
  //     res.status(500).json({
  //       error: error instanceof Error ? error.message : 'Failed to get stories'
  //     });
  //   }
  // });

  // Update a story page Dynamodb
  app.patch('/api/stories/:storyId/pages/:pageId', async (req, res) => {
    try {
      const { text, imagePrompt } = req.body;
      const storyId = req.params.storyId;
      const pageId = req.params.pageId;

      let userId: string;
      try {
        userId = extractUserIdFromToken(req.headers.authorization);
      } catch (tokenError) {
        console.error('Token extraction error:', tokenError);
        return res.status(401).json({ error: tokenError instanceof Error ? tokenError.message : 'Invalid token' });
      }

      // Get page details from DynamoDB using pageId
      let pageNumber: number;
      try {
        // Find the page by pageId to get its pageNumber
        const { getStoryPageByPageId } = await import('./services/dynamodb/story/index.js');
        const pageData = await getStoryPageByPageId(storyId, pageId);
        
        if (!pageData) {
          return res.status(404).json({ error: 'Page not found' });
        }
        
        pageNumber = pageData.pageNo; // Get actual pageNumber from DB
      } catch (findError) {
        console.error('Failed to find page:', findError);
        return res.status(404).json({ error: 'Page not found' });
      }
      // Update page text and imagePrompt in DynamoDB if provided
      if (text !== undefined || imagePrompt !== undefined) {
        const pageUpdates = [];
        const updateData: any = { pageNumber };
        
        if (text !== undefined) updateData.text = text;
        if (imagePrompt !== undefined) updateData.imagePrompt = imagePrompt;
        
        pageUpdates.push(updateData);

        await editStory({
          storyId,
          userId,
          pages: pageUpdates
        });
      }

      res.json({
        message: 'Page updated successfully',
        storyId,
        pageId,
        pageNumber,
        updatedFields: {
          ...(text !== undefined && { text }),
          ...(imagePrompt !== undefined && { imagePrompt })
        }
      });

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


// // Get available image styles
//   app.get('/api/styles', async (req, res) => {
//     try {
//       const styles = Object.values(IMAGE_STYLES).map(style => ({
//         id: style.id,
//         name: style.name,
//         description: style.prompt.substring(0, 100) + '...' // Preview of the style
//       }));
//       res.json(styles);
//     } catch (error) {
//       console.error('Get styles error:', error);
//       res.status(500).json({
//         error: error instanceof Error ? error.message : 'Failed to get styles'
//       });
//     }
//   });

  const httpServer = createServer(app);

  return httpServer;
}
