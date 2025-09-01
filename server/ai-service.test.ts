import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AnalysisOptions, AnalysisResult } from './ai-service';

const mocks = {
  openaiCreate: vi.fn(),
  anthropicCreate: vi.fn(),
};

vi.mock('openai', () => ({
  default: vi.fn(() => ({
    chat: {
      completions: {
        create: (...args: any[]) => mocks.openaiCreate(...args),
      },
    },
  })),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn(() => ({
    messages: {
      create: (...args: any[]) => mocks.anthropicCreate(...args),
    },
  })),
}));

process.env.ANTHROPIC_API_KEY = 'test-key';

import { buildPrompt, analyzeConversation } from './ai-service';

const mockAnalysisResult: AnalysisResult = {
  speakers: ['User1', 'User2'],
  messages: [
    { speaker: 'User1', content: 'Hello' },
    { speaker: 'User2', content: 'Hi there' },
  ],
  issues: [],
  summary: {
    overallClarity: 10,
    keyInsights: [],
    recommendations: [],
    communicationPatterns: [],
  },
  clarityScore: 100,
};

describe('buildPrompt', () => {
    const conversationText = 'Hello, how are you?';
    const baseOptions: AnalysisOptions = {
      model: 'gpt-4o-mini',
      reasoningLevel: 'deep',
      language: 'English',
      analysisDepth: 'deep',
    };

    it('should include the conversation text', () => {
      const prompt = buildPrompt(conversationText, baseOptions);
      expect(prompt).toContain(conversationText);
    });

    it('should include the correct reasoning level instruction for "deep"', () => {
      const prompt = buildPrompt(conversationText, { ...baseOptions, reasoningLevel: 'deep' });
      expect(prompt).toContain('Provide in-depth analysis with context and actionable recommendations.');
    });

    it('should include the correct reasoning level instruction for "context"', () => {
      const prompt = buildPrompt(conversationText, { ...baseOptions, reasoningLevel: 'context' });
      expect(prompt).toContain('Provide deep semantic analysis with psychological insights.');
    });

    it('should use default reasoning level instruction for unknown value', () => {
      const prompt = buildPrompt(conversationText, { ...baseOptions, reasoningLevel: 'unknown' });
      expect(prompt).toContain('Provide in-depth analysis with context and actionable recommendations.');
    });

    it('should include the correct analysis depth instruction for "deep"', () => {
      const prompt = buildPrompt(conversationText, { ...baseOptions, analysisDepth: 'deep' });
      expect(prompt).toContain('Perform semantic analysis of word choices, connotations, and implied meanings.');
    });

    it('should include the correct analysis depth instruction for "context"', () => {
      const prompt = buildPrompt(conversationText, { ...baseOptions, analysisDepth: 'context' });
      expect(prompt).toContain('Include contextual analysis, cultural considerations, and relationship dynamics.');
    });

    it('should use default analysis depth instruction for unknown value', () => {
      const prompt = buildPrompt(conversationText, { ...baseOptions, analysisDepth: 'unknown' });
      expect(prompt).toContain('Perform semantic analysis of word choices, connotations, and implied meanings.');
    });

    it('should include the specified language', () => {
      const prompt = buildPrompt(conversationText, { ...baseOptions, language: 'Spanish' });
      expect(prompt).toContain('Language: Spanish');
    });
  });

describe('analyzeConversation', () => {
  const conversationText = 'User1: Hello\nUser2: Hi there';
  const options: AnalysisOptions = {
    model: 'gpt-4o-mini',
    reasoningLevel: 'deep',
    language: 'English',
    analysisDepth: 'deep',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openaiCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify(mockAnalysisResult) } }],
    });
    mocks.anthropicCreate.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify(mockAnalysisResult) }],
    });
  });

  it('should call gpt-4o-mini by default', async () => {
    const result = await analyzeConversation(conversationText, { ...options, model: 'unknown' });
    expect(mocks.openaiCreate).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-4o-mini' }));
    expect(result).toEqual(mockAnalysisResult);
  });

  it('should call gpt-4o when specified', async () => {
    const result = await analyzeConversation(conversationText, { ...options, model: 'gpt-4o' });
    expect(mocks.openaiCreate).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-4o' }));
    expect(result).toEqual(mockAnalysisResult);
  });

  it('should call claude when specified', async () => {
    const result = await analyzeConversation(conversationText, { ...options, model: 'claude-3-5-sonnet' });
    expect(mocks.anthropicCreate).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-3-5-sonnet-20241022' }));
    expect(result).toEqual(mockAnalysisResult);
  });

  it('should throw an error when the API call fails', async () => {
    mocks.openaiCreate.mockRejectedValue(new Error('API Error'));
    await expect(analyzeConversation(conversationText, options)).rejects.toThrow('Failed to analyze conversation: API Error');
  });
});
