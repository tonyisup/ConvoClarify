import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { insertConversationSchema, insertAnalysisSchema, insertUserFeedbackSchema, insertSharedAnalysisSchema } from "@shared/schema";
import { analyzeConversation, extractTextFromImage, parseConversation } from "./ai-service";
import { setupAuth, isAuthenticated } from "./replitAuth";
import Stripe from "stripe";
import { randomBytes } from "crypto";
import puppeteer from "puppeteer";

// Development authentication bypass
const devAuthBypass = (req: any, res: any, next: any) => {
  // Create a mock user for development
  req.user = {
    claims: {
      sub: 'dev-user-123',
      email: 'dev@example.com',
      first_name: 'Dev',
      last_name: 'User'
    },
    expires_at: Math.floor(Date.now() / 1000) + 3600 // 1 hour from now
  };
  req.isAuthenticated = () => true;
  next();
};

// Combined authentication middleware
const authMiddleware = (req: any, res: any, next: any) => {
  if (process.env.NODE_ENV === 'local') {
    return devAuthBypass(req, res, next);
  }
  return isAuthenticated(req, res, next);
};

// Initialize Stripe
if (!process.env.STRIPE_SECRET_KEY) {
  throw new Error('Missing required Stripe secret: STRIPE_SECRET_KEY');
}
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: "2025-07-30.basil",
});

export async function registerRoutes(app: Express): Promise<Server> {
  // Setup authentication (skip in local development)
  if (process.env.NODE_ENV !== 'local') {
    await setupAuth(app);
  } else {
    // Create development user if it doesn't exist
    try {
      await storage.upsertUser({
        id: 'dev-user-123',
        email: 'dev@example.com',
        firstName: 'Dev',
        lastName: 'User',
        subscriptionPlan: 'premium', // Give premium access for development
        subscriptionStatus: 'active',
        monthlyAnalysisCount: 0
      });
      console.log('Development user created/updated');
    } catch (error) {
      console.log('Development user setup error:', error);
    }
  }

  // Get authenticated user
  app.get('/api/auth/user', authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const user = await storage.getUser(userId);
      res.json(user);
    } catch (error) {
      console.error("Error fetching user:", error);
      res.status(500).json({ message: "Failed to fetch user" });
    }
  });

  // User subscription endpoint
  app.get('/api/user/subscription', authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const user = await storage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      res.json({
        subscriptionPlan: user.subscriptionPlan,
        subscriptionStatus: user.subscriptionStatus,
        monthlyAnalysisCount: user.monthlyAnalysisCount,
        subscriptionEndsAt: user.subscriptionEndsAt,
      });
    } catch (error) {
      console.error("Error fetching user subscription:", error);
      res.status(500).json({ message: "Failed to fetch subscription data" });
    }
  });

  // Create a new conversation
  app.post("/api/conversations", authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const user = await storage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      // Check subscription limits
      const currentMonth = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
      const monthlyUsage = await storage.getUserMonthlyUsage(userId, currentMonth);
      const plan = user.subscriptionPlan || 'free';
      
      let monthlyLimit = 5; // Free plan default
      if (plan === 'pro') monthlyLimit = 50;
      if (plan === 'premium') monthlyLimit = 200;
      
      if (monthlyUsage >= monthlyLimit && plan !== 'premium') {
        return res.status(403).json({ 
          message: "Monthly analysis limit reached", 
          limit: monthlyLimit,
          usage: monthlyUsage,
          plan 
        });
      }

      let conversationText = req.body.text;
      
      // If there are images but no text, extract text from all images
      if (req.body.imageUrls && req.body.imageUrls.length > 0 && (!conversationText || conversationText === "Text extracted from image")) {
        try {
          const extractedTexts: string[] = [];
          
          for (let i = 0; i < req.body.imageUrls.length; i++) {
            const imageUrl = req.body.imageUrls[i];
            console.log(`Extracting text from image ${i + 1}/${req.body.imageUrls.length}`);
            
            try {
              // Extract base64 data from data URL
              const base64Data = imageUrl.split(',')[1];
              const extractedText = await extractTextFromImage(base64Data);
              
              if (extractedText && extractedText.trim()) {
                extractedTexts.push(`=== Screenshot ${i + 1} ===\n${extractedText}`);
              } else {
                extractedTexts.push(`=== Screenshot ${i + 1} ===\n[No text could be extracted from this image]`);
              }
            } catch (imageError) {
              console.error(`Failed to extract text from image ${i + 1}:`, imageError);
              extractedTexts.push(`=== Screenshot ${i + 1} ===\n[Error extracting text from this image]`);
            }
          }
          
          conversationText = extractedTexts.length > 0 
            ? extractedTexts.join('\n\n') 
            : "No text could be extracted from any of the images";
            
        } catch (error) {
          console.error("Failed to extract text from images:", error);
          conversationText = "Error extracting text from images";
        }
      }

      const validatedData = insertConversationSchema.parse({
        ...req.body,
        text: conversationText,
        userId
      });
      const conversation = await storage.createConversation(validatedData);
      
      // Parse the conversation to extract speakers and messages for the editor
      try {
        const parseResult = await parseConversation(conversationText, { 
          model: req.body.aiModel || "gpt-4o-mini" 
        });
        
        // Return conversation with parsed data for the editor
        res.json({
          ...conversation,
          speakers: parseResult.speakers,
          messages: parseResult.messages
        });
      } catch (parseError) {
        console.error("Failed to parse conversation:", parseError);
        // Return conversation without parsed data if parsing fails
        res.json(conversation);
      }
    } catch (error) {
      res.status(400).json({ 
        message: "Invalid conversation data", 
        error: error instanceof Error ? error.message : "Unknown error" 
      });
    }
  });

  // Get user's conversation history
  app.get("/api/conversations", authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const history = await storage.getUserConversationHistory(userId);
      res.json(history);
    } catch (error) {
      res.status(500).json({ 
        message: "Failed to retrieve conversation history",
        error: error instanceof Error ? error.message : "Unknown error"
      });
    }
  });

  // Get a conversation by ID
  app.get("/api/conversations/:id", async (req, res) => {
    try {
      const conversation = await storage.getConversation(req.params.id);
      if (!conversation) {
        return res.status(404).json({ message: "Conversation not found" });
      }
      res.json(conversation);
    } catch (error) {
      res.status(500).json({ 
        message: "Failed to retrieve conversation",
        error: error instanceof Error ? error.message : "Unknown error"
      });
    }
  });

  // Analyze a conversation
  app.post("/api/conversations/:id/analyze", async (req, res) => {
    try {
      const conversation = await storage.getConversation(req.params.id);
      if (!conversation) {
        return res.status(404).json({ message: "Conversation not found" });
      }

      // Check if analysis already exists
      const existingAnalysis = await storage.getAnalysisByConversationId(conversation.id);
      if (existingAnalysis) {
        return res.json(existingAnalysis);
      }

      // Perform analysis using the selected AI model
      const analysisResult = await analyzeConversation(
        conversation.text,
        {
          model: conversation.aiModel || "gpt-4o-mini",
          reasoningLevel: conversation.reasoningLevel || "deep",
          language: conversation.language || "english",
          analysisDepth: conversation.analysisDepth || "deep"
        }
      );

      // Store the analysis
      const analysisData = insertAnalysisSchema.parse({
        conversationId: conversation.id,
        speakers: analysisResult.speakers,
        issues: analysisResult.issues,
        summary: analysisResult.summary,
        clarityScore: analysisResult.clarityScore,
      });

      const analysis = await storage.createAnalysis(analysisData);
      
      // Return analysis with parsed messages for frontend
      res.json({
        ...analysis,
        messages: analysisResult.messages
      });
    } catch (error) {
      res.status(500).json({ 
        message: "Failed to analyze conversation",
        error: error instanceof Error ? error.message : "Unknown error"
      });
    }
  });

  // Get analysis by conversation ID
  app.get("/api/conversations/:id/analysis", async (req, res) => {
    try {
      const analysis = await storage.getAnalysisByConversationId(req.params.id);
      if (!analysis) {
        return res.status(404).json({ message: "Analysis not found" });
      }
      res.json(analysis);
    } catch (error) {
      res.status(500).json({ 
        message: "Failed to retrieve analysis",
        error: error instanceof Error ? error.message : "Unknown error"
      });
    }
  });

  // Re-analyze conversation with corrected speaker/message data
  app.post("/api/conversations/:id/reanalyze", async (req, res) => {
    try {
      const conversation = await storage.getConversation(req.params.id);
      if (!conversation) {
        return res.status(404).json({ message: "Conversation not found" });
      }

      const { speakers, messages } = req.body;

      // Create a corrected conversation text from the messages
      const correctedText = messages.map((msg: any) => 
        `${msg.speaker}: ${msg.content}`
      ).join('\n');

      // Re-analyze with corrected data using original AI settings
      const analysisResult = await analyzeConversation(
        correctedText,
        {
          model: conversation.aiModel || "gpt-4o-mini",
          reasoningLevel: conversation.reasoningLevel || "deep",
          language: conversation.language || "english",
          analysisDepth: conversation.analysisDepth || "deep"
        }
      );

      // Delete existing analysis to create fresh one
      const existingAnalysis = await storage.getAnalysisByConversationId(conversation.id);
      if (existingAnalysis) {
        await storage.deleteAnalysis(existingAnalysis.id);
      }

      // Store the new analysis
      const analysisData = insertAnalysisSchema.parse({
        conversationId: conversation.id,
        speakers: speakers,
        issues: analysisResult.issues,
        summary: analysisResult.summary,
        clarityScore: analysisResult.clarityScore,
      });

      const analysis = await storage.createAnalysis(analysisData);
      
      // Return analysis with corrected messages for frontend
      res.json({
        ...analysis,
        messages: messages
      });

    } catch (error) {
      console.error("Failed to reanalyze conversation:", error);
      res.status(500).json({ 
        message: "Failed to reanalyze conversation",
        error: error instanceof Error ? error.message : "Unknown error"
      });
    }
  });

  // Submit user feedback for pain points
  app.post("/api/feedback", authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      
      const validatedData = insertUserFeedbackSchema.parse({
        ...req.body,
        userId
      });
      
      const feedback = await storage.createUserFeedback(validatedData);
      
      res.json({ 
        success: true, 
        message: "Feedback submitted successfully",
        feedbackId: feedback.id 
      });
    } catch (error) {
      console.error("Failed to submit feedback:", error);
      res.status(400).json({ 
        message: "Failed to submit feedback", 
        error: error instanceof Error ? error.message : "Unknown error" 
      });
    }
  });

  // Create a shareable link for an analysis
  app.post("/api/conversations/:id/share", authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const conversationId = req.params.id;
      
      // Verify user owns the conversation
      const conversation = await storage.getConversation(conversationId);
      if (!conversation || conversation.userId !== userId) {
        return res.status(404).json({ message: "Conversation not found" });
      }
      
      // Verify analysis exists
      const analysis = await storage.getAnalysisByConversationId(conversationId);
      if (!analysis) {
        return res.status(404).json({ message: "Analysis not found" });
      }
      
      // Generate unique share token
      const shareToken = randomBytes(32).toString('hex');
      
      const shareData = insertSharedAnalysisSchema.parse({
        conversationId,
        analysisId: analysis.id,
        shareToken,
        createdBy: userId,
      });
      
      const share = await storage.createSharedAnalysis(shareData);
      
      res.json({ 
        shareToken: share.shareToken,
        shareUrl: `${req.protocol}://${req.get('host')}/shared/${share.shareToken}`,
        message: "Share link created successfully"
      });
    } catch (error) {
      console.error("Failed to create share:", error);
      res.status(500).json({ 
        message: "Failed to create share link", 
        error: error instanceof Error ? error.message : "Unknown error" 
      });
    }
  });

  // Get shared analysis (no auth required)
  app.get("/api/shared/:shareToken", async (req, res) => {
    try {
      const shareToken = req.params.shareToken;
      
      const sharedData = await storage.getSharedAnalysis(shareToken);
      if (!sharedData) {
        return res.status(404).json({ message: "Shared analysis not found or expired" });
      }
      
      // Parse the conversation text to get messages for display
      let messages = [];
      try {
        const parseResult = await parseConversation(sharedData.conversation.text, { 
          model: sharedData.conversation.aiModel || "gpt-4o-mini" 
        });
        messages = parseResult.messages;
      } catch (parseError) {
        console.error("Failed to parse conversation for shared view:", parseError);
        // Fallback: create simple messages from raw text
        messages = sharedData.conversation.text.split('\n').filter(line => line.trim()).map((line, index) => ({
          speaker: `Speaker ${String.fromCharCode(65 + (index % 4))}`,
          content: line.trim(),
          timestamp: null
        }));
      }

      // Create anonymous speaker mapping for privacy
      const uniqueSpeakers = Array.from(new Set(messages.map(msg => msg.speaker)));
      const speakerMap = new Map();
      uniqueSpeakers.forEach((speaker, index) => {
        speakerMap.set(speaker, `Speaker ${String.fromCharCode(65 + index)}`); // Speaker A, B, C, etc.
      });

      // Helper function to anonymize text thoroughly
      const anonymizeText = (text: any): any => {
        if (!text || typeof text !== 'string') return text;
        
        let anonymizedText = text;
        speakerMap.forEach((anonymousName, originalName) => {
          // Escape special regex characters in the original name
          const escapedName = originalName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          
          // Replace speaker names in various formats
          anonymizedText = anonymizedText.replace(new RegExp(`"${escapedName}"`, 'gi'), `"${anonymousName}"`);
          anonymizedText = anonymizedText.replace(new RegExp(`'${escapedName}'`, 'gi'), `'${anonymousName}'`);
          anonymizedText = anonymizedText.replace(new RegExp(`\\b${escapedName}\\b`, 'gi'), anonymousName);
          anonymizedText = anonymizedText.replace(new RegExp(`${escapedName}:`, 'gi'), `${anonymousName}:`);
          anonymizedText = anonymizedText.replace(new RegExp(`${escapedName}\\s+says?`, 'gi'), `${anonymousName} says`);
          anonymizedText = anonymizedText.replace(new RegExp(`${escapedName}\\s+responds?`, 'gi'), `${anonymousName} responds`);
          anonymizedText = anonymizedText.replace(new RegExp(`${escapedName}\\s+asks?`, 'gi'), `${anonymousName} asks`);
          anonymizedText = anonymizedText.replace(new RegExp(`${escapedName}\\s+mentions?`, 'gi'), `${anonymousName} mentions`);
        });
        
        return anonymizedText;
      };

      // Anonymize messages (both speaker names and content)
      const anonymizedMessages = messages.map(msg => ({
        ...msg,
        speaker: speakerMap.get(msg.speaker) || msg.speaker,
        content: anonymizeText(msg.content)
      }));

      // Anonymize analysis data
      const anonymizedAnalysis = {
        ...sharedData.analysis,
        messages: anonymizedMessages,
        speakers: Array.from(speakerMap.values()),
        issues: sharedData.analysis.issues?.map((issue: any) => ({
          ...issue,
          description: anonymizeText(issue.description),
          suggestion: anonymizeText(issue.suggestion)
        })) || [],
        summary: typeof sharedData.analysis.summary === 'object' ? {
          ...sharedData.analysis.summary,
          insights: anonymizeText(sharedData.analysis.summary.insights),
          recommendations: anonymizeText(sharedData.analysis.summary.recommendations),
          overallAssessment: anonymizeText(sharedData.analysis.summary.overallAssessment)
        } : anonymizeText(sharedData.analysis.summary)
      };
      
      // Increment view count
      await storage.incrementShareViewCount(shareToken);
      
      res.json({
        conversation: sharedData.conversation,
        analysis: anonymizedAnalysis,
        shareInfo: {
          viewCount: sharedData.share.viewCount + 1,
          createdAt: sharedData.share.createdAt,
        }
      });
    } catch (error) {
      console.error("Failed to get shared analysis:", error);
      res.status(500).json({ 
        message: "Failed to retrieve shared analysis", 
        error: error instanceof Error ? error.message : "Unknown error" 
      });
    }
  });

  // Export analysis as PDF
  app.get("/api/conversations/:id/export", authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const conversationId = req.params.id;
      
      // Verify user owns the conversation
      const conversation = await storage.getConversation(conversationId);
      if (!conversation || conversation.userId !== userId) {
        return res.status(404).json({ message: "Conversation not found" });
      }
      
      // Get analysis
      const analysis = await storage.getAnalysisByConversationId(conversationId);
      if (!analysis) {
        return res.status(404).json({ message: "Analysis not found" });
      }

      // Parse messages for display
      let messages = [];
      try {
        const parseResult = await parseConversation(conversation.text, { 
          model: conversation.aiModel || "gpt-4o-mini" 
        });
        messages = parseResult.messages;
      } catch (parseError) {
        console.error("Failed to parse conversation for PDF:", parseError);
        messages = [];
      }

      // Generate PDF
      const browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      });

      const page = await browser.newPage();
      
      // Create HTML content for PDF
      const htmlContent = generatePDFHTML({
        conversation,
        analysis: { ...analysis, messages },
        createdAt: new Date().toISOString()
      });
      
      await page.setContent(htmlContent, { waitUntil: 'networkidle0' });
      
      const pdf = await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '1cm', right: '1cm', bottom: '1cm', left: '1cm' }
      });
      
      await browser.close();
      
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="conversation-analysis-${conversationId.slice(0, 8)}.pdf"`);
      res.send(pdf);
      
    } catch (error) {
      console.error("Failed to generate PDF:", error);
      res.status(500).json({ 
        message: "Failed to generate PDF report", 
        error: error instanceof Error ? error.message : "Unknown error" 
      });
    }
  });

  // Helper function to generate PDF HTML
  function generatePDFHTML(data: { conversation: any, analysis: any, createdAt: string }) {
    const { conversation, analysis, createdAt } = data;
    
    const criticalIssues = analysis.issues?.filter((issue: any) => issue.severity === 'critical').length || 0;
    const moderateIssues = analysis.issues?.filter((issue: any) => issue.severity === 'moderate').length || 0;
    const minorIssues = analysis.issues?.filter((issue: any) => issue.severity === 'minor').length || 0;
    
    return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>Conversation Analysis Report</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; margin: 0; padding: 20px; }
        .header { text-align: center; border-bottom: 2px solid #e5e5e5; padding-bottom: 20px; margin-bottom: 30px; }
        .title { font-size: 24px; font-weight: bold; color: #1f2937; margin-bottom: 10px; }
        .subtitle { color: #6b7280; font-size: 14px; }
        .summary-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 20px; margin-bottom: 30px; }
        .summary-card { text-align: center; padding: 15px; border-radius: 8px; border: 1px solid #e5e5e5; }
        .summary-card.critical { background: #fef2f2; border-color: #fecaca; }
        .summary-card.moderate { background: #fffbeb; border-color: #fed7aa; }
        .summary-card.minor { background: #eff6ff; border-color: #bfdbfe; }
        .summary-card.score { background: #f0fdf4; border-color: #bbf7d0; }
        .summary-number { font-size: 28px; font-weight: bold; margin-bottom: 5px; }
        .summary-label { font-size: 12px; color: #6b7280; }
        .critical .summary-number { color: #dc2626; }
        .moderate .summary-number { color: #d97706; }
        .minor .summary-number { color: #2563eb; }
        .score .summary-number { color: #16a34a; }
        .section { margin-bottom: 30px; }
        .section-title { font-size: 18px; font-weight: bold; margin-bottom: 15px; color: #1f2937; }
        .message { margin-bottom: 15px; padding: 10px; border-left: 4px solid #e5e5e5; }
        .speaker { font-weight: bold; color: #2563eb; margin-bottom: 5px; }
        .content { color: #374151; line-height: 1.5; }
        .issue { margin-bottom: 20px; padding: 15px; border: 1px solid #e5e5e5; border-radius: 8px; }
        .issue-header { display: flex; align-items: center; margin-bottom: 10px; }
        .issue-icon { width: 20px; height: 20px; margin-right: 10px; border-radius: 50%; display: inline-block; }
        .issue-icon.critical { background: #dc2626; }
        .issue-icon.moderate { background: #d97706; }
        .issue-icon.minor { background: #2563eb; }
        .issue-title { font-weight: bold; color: #1f2937; }
        .issue-severity { font-size: 12px; padding: 2px 8px; border-radius: 12px; margin-left: 10px; }
        .issue-severity.critical { background: #fecaca; color: #991b1b; }
        .issue-severity.moderate { background: #fed7aa; color: #92400e; }
        .issue-severity.minor { background: #bfdbfe; color: #1e40af; }
        .issue-description { color: #4b5563; margin-bottom: 10px; line-height: 1.5; }
        .issue-suggestion { color: #059669; background: #f0fdfa; padding: 10px; border-radius: 6px; line-height: 1.5; }
        .footer { text-align: center; margin-top: 40px; padding-top: 20px; border-top: 1px solid #e5e5e5; color: #6b7280; font-size: 12px; }
      </style>
    </head>
    <body>
      <div class="header">
        <div class="title">Conversation Analysis Report</div>
        <div class="subtitle">Generated on ${new Date(createdAt).toLocaleDateString()} at ${new Date(createdAt).toLocaleTimeString()}</div>
      </div>

      <div class="summary-grid">
        <div class="summary-card critical">
          <div class="summary-number">${criticalIssues}</div>
          <div class="summary-label">Critical Issues</div>
        </div>
        <div class="summary-card moderate">
          <div class="summary-number">${moderateIssues}</div>
          <div class="summary-label">Moderate Issues</div>
        </div>
        <div class="summary-card minor">
          <div class="summary-number">${minorIssues}</div>
          <div class="summary-label">Minor Issues</div>
        </div>
        <div class="summary-card score">
          <div class="summary-number">${analysis.clarityScore || 0}%</div>
          <div class="summary-label">Clarity Score</div>
        </div>
      </div>

      ${analysis.messages && analysis.messages.length > 0 ? `
      <div class="section">
        <div class="section-title">Analyzed Conversation</div>
        ${analysis.messages.map((msg: any) => `
          <div class="message">
            <div class="speaker">${msg.speaker}</div>
            <div class="content">${msg.content}</div>
          </div>
        `).join('')}
      </div>
      ` : ''}

      ${analysis.issues && analysis.issues.length > 0 ? `
      <div class="section">
        <div class="section-title">Identified Issues</div>
        ${analysis.issues.map((issue: any, index: number) => `
          <div class="issue">
            <div class="issue-header">
              <span class="issue-icon ${issue.severity}"></span>
              <span class="issue-title">${getCategoryLabel(issue.type)}</span>
              <span class="issue-severity ${issue.severity}">${issue.severity.toUpperCase()}</span>
            </div>
            <div class="issue-description">${issue.description || ''}</div>
            ${issue.suggestion ? `<div class="issue-suggestion"><strong>Suggestion:</strong> ${issue.suggestion}</div>` : ''}
          </div>
        `).join('')}
      </div>
      ` : ''}

      ${analysis.summary ? `
      <div class="section">
        <div class="section-title">Analysis Summary</div>
        <div style="color: #374151; line-height: 1.6;">
          ${typeof analysis.summary === 'object' ? 
            `<div><strong>Insights:</strong> ${analysis.summary.insights || ''}</div>
             <div style="margin-top: 15px;"><strong>Recommendations:</strong> ${analysis.summary.recommendations || ''}</div>
             <div style="margin-top: 15px;"><strong>Overall Assessment:</strong> ${analysis.summary.overallAssessment || ''}</div>` :
            analysis.summary
          }
        </div>
      </div>
      ` : ''}

      <div class="footer">
        Generated by ConversationClarify • conversationclarify.com
      </div>
    </body>
    </html>
    `;

    function getCategoryLabel(type: string) {
      switch (type) {
        case "assumption_gap": return "Assumption Gap";
        case "ambiguous_language": return "Ambiguous Language";
        case "tone_mismatch": return "Tone Mismatch";
        case "implicit_meaning": return "Implicit Meaning";
        default: return "Other";
      }
    }
  }

  // Subscription and billing routes
  
  // Get subscription plans
  app.get("/api/subscription-plans", async (req, res) => {
    try {
      const plans = await storage.getSubscriptionPlans();
      res.json(plans);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch subscription plans" });
    }
  });

  // Get user's subscription status and usage
  app.get("/api/subscription/status", authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const user = await storage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const currentMonth = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
      const monthlyUsage = await storage.getUserMonthlyUsage(userId, currentMonth);
      
      const plan = user.subscriptionPlan || 'free';
      let monthlyLimit = 5; // Free plan default
      if (plan === 'pro') monthlyLimit = 50;
      if (plan === 'premium') monthlyLimit = 200;

      res.json({
        subscriptionStatus: user.subscriptionStatus || 'free',
        subscriptionPlan: plan,
        monthlyUsage,
        monthlyLimit,
        subscriptionEndsAt: user.subscriptionEndsAt,
        stripeCustomerId: user.stripeCustomerId,
        stripeSubscriptionId: user.stripeSubscriptionId,
      });
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch subscription status" });
    }
  });

  // Create subscription
  app.post('/api/subscription/create', authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const { planId } = req.body;
      
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      if (!user.email) {
        return res.status(400).json({ message: "User email required" });
      }

      let customer;
      if (!stripe) {
        return res.status(500).json({ message: "Stripe not configured" });
      }
      if (user.stripeCustomerId) {
        customer = await stripe.customers.retrieve(user.stripeCustomerId);
      } else {
        customer = await stripe.customers.create({
          email: user.email,
          name: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
        });
        await storage.updateUserSubscription(userId, {
          stripeCustomerId: customer.id,
        });
      }

      // Get plan details
      const plans = await storage.getSubscriptionPlans();
      const selectedPlan = plans.find(p => p.id === planId);
      
      if (!selectedPlan) {
        return res.status(404).json({ message: "Plan not found" });
      }

      if (!stripe) {
        return res.status(500).json({ message: "Stripe not configured" });
      }
      const subscription = await stripe.subscriptions.create({
        customer: customer.id,
        items: [{
          price: selectedPlan.stripePriceId,
        }],
        payment_behavior: 'default_incomplete',
        payment_settings: { save_default_payment_method: 'on_subscription' },
        expand: ['latest_invoice.payment_intent'],
      });

      await storage.updateUserSubscription(userId, {
        stripeSubscriptionId: subscription.id,
        subscriptionStatus: 'pending',
        subscriptionPlan: selectedPlan.id,
      });

      res.json({
        subscriptionId: subscription.id,
        clientSecret: (subscription.latest_invoice as any)?.payment_intent?.client_secret,
      });
    } catch (error: any) {
      console.error("Subscription creation error:", error);
      res.status(500).json({ message: "Failed to create subscription", error: error.message });
    }
  });

  // Cancel subscription
  app.post('/api/subscription/cancel', authMiddleware, async (req: any, res) => {
    try {
      const userId = req.user.claims.sub;
      const user = await storage.getUser(userId);
      
      if (!user?.stripeSubscriptionId) {
        return res.status(404).json({ message: "No active subscription found" });
      }

      if (!stripe) {
        return res.status(500).json({ message: "Stripe not configured" });
      }
      await stripe.subscriptions.update(user.stripeSubscriptionId, {
        cancel_at_period_end: true,
      });

      await storage.updateUserSubscription(userId, {
        subscriptionStatus: 'canceled',
      });

      res.json({ message: "Subscription will be canceled at the end of the billing period" });
    } catch (error: any) {
      console.error("Subscription cancellation error:", error);
      res.status(500).json({ message: "Failed to cancel subscription", error: error.message });
    }
  });

  // Stripe webhook handler
  app.post('/api/webhooks/stripe', async (req, res) => {
    if (!stripe) {
      return res.status(500).json({ message: "Stripe not configured" });
    }
    let event;

    try {
      const signature = req.headers['stripe-signature'];
      event = stripe.webhooks.constructEvent(
        req.body,
        signature!,
        process.env.STRIPE_WEBHOOK_SECRET!
      );
    } catch (err: any) {
      console.error(`Webhook signature verification failed:`, err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
      switch (event.type) {
        case 'customer.subscription.created':
        case 'customer.subscription.updated': {
          const subscription = event.data.object as Stripe.Subscription;
          const customer = await stripe!.customers.retrieve(subscription.customer as string);
          
          if ('email' in customer && customer.email) {
            // Find user by email and update subscription
            const users = await storage.getSubscriptionPlans(); // This would need a getUserByEmail method
            // For now, we'll skip this part and handle it in the frontend
          }
          break;
        }
        
        case 'customer.subscription.deleted': {
          const subscription = event.data.object as Stripe.Subscription;
          // Handle subscription deletion
          break;
        }
        
        case 'invoice.payment_succeeded': {
          const invoice = event.data.object as Stripe.Invoice;
          // Handle successful payment
          break;
        }
        
        case 'invoice.payment_failed': {
          const invoice = event.data.object as Stripe.Invoice;
          // Handle failed payment
          break;
        }
      }

      res.json({ received: true });
    } catch (error) {
      console.error('Webhook handling error:', error);
      res.status(500).json({ error: 'Webhook handling failed' });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
