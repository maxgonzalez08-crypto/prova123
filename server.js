const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const { Groq } = require('groq-sdk');

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors({
    origin: [
        'http://localhost:3000',
        'http://127.0.0.1:3000',
        'https://*.replit.dev',
        'https://*.replit.co',
        'file://', // For APK/mobile app
        'capacitor://', // For Capacitor apps
        'ionic://' // For Ionic apps
    ],
    credentials: true
}));
app.use(express.json());

// Initialize Supabase client
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
let supabase = null;

if (supabaseUrl && supabaseServiceKey) {
    supabase = createClient(supabaseUrl, supabaseServiceKey);
    console.log('Supabase client initialized');
} else {
    console.warn('Supabase credentials not found. User data features will be disabled.');
}

// Initialize Groq client
const groqApiKey = process.env.GROQ_API_KEY;
let groqClient = null;

if (groqApiKey && groqApiKey.trim()) {
    try {
        groqClient = new Groq({ apiKey: groqApiKey.trim() });
        console.log('✅ Groq client initialized successfully');
        console.log('API key format:', groqApiKey.startsWith('gsk_') ? '✅ Valid format (gsk_...)' : '⚠️ Unexpected format');
    } catch (error) {
        console.error('❌ Failed to initialize Groq client:', error.message);
    }
} else {
    console.warn('❌ Groq API key not found or empty. AI features will be disabled.');
    console.log('💡 Add GROQ_API_KEY to Secrets with a valid key from https://console.groq.com/keys');
}

// Helper function to call Groq AI
async function callAI(prompt, retries = 2) {
    if (!groqClient) {
        console.error('AI service not configured - missing GROQ_API_KEY');
        throw new Error('AI service not configured. Please add GROQ_API_KEY to Secrets.');
    }

    console.log('Making AI request with prompt length:', prompt.length);

    try {
        const response = await groqClient.chat.completions.create({
            model: "llama3-8b-8192",
            messages: [
                {
                    role: "system",
                    content: "You are a helpful financial advisor AI assistant. You provide practical, actionable financial advice to help users manage their money better. Always be encouraging and supportive while being realistic about financial goals. Keep responses concise (under 200 words) and provide specific, actionable advice."
                },
                {
                    role: "user",
                    content: prompt
                }
            ],
            max_tokens: 300,
            temperature: 0.7
        });

        console.log('AI response received successfully');

        if (!response.choices || !response.choices[0] || !response.choices[0].message) {
            console.error('Invalid AI response structure:', JSON.stringify(response, null, 2));
            throw new Error('Invalid response from AI service');
        }

        return response.choices[0].message.content;
    } catch (error) {
        console.error('Groq API Error Details:', {
            status: error.status,
            message: error.message,
            code: error.error?.error?.code,
            type: error.error?.error?.type,
            stack: error.stack
        });

        // Handle rate limiting with retries
        if ((error.status === 429 || error.message.includes('rate limit')) && retries > 0) {
            console.log(`Rate limited. Retrying in ${3 - retries + 1} seconds... (${retries} retries left)`);
            await new Promise(resolve => setTimeout(resolve, (3 - retries + 1) * 1000));
            return callAI(prompt, retries - 1);
        }

        let errorMessage = 'AI service temporarily unavailable';
        if (error.status === 401 || error.status === 403) {
            errorMessage = 'Invalid API key or insufficient permissions';
            console.error('Authentication error - check GROQ_API_KEY');
        } else if (error.status === 404) {
            errorMessage = 'AI model not found or not accessible';
            console.error('Model not found - check if llama3-8b-8192 is available');
        } else if (error.status === 429) {
            errorMessage = 'Rate limit exceeded. Please wait and try again later.';
        } else if (error.status === 500 || error.status >= 500) {
            errorMessage = 'AI service internal error. Please try again later.';
        } else if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED') {
            errorMessage = 'Unable to connect to AI service. Check internet connection.';
        }

        throw new Error(errorMessage);
    }
}

// Helper function to get user expenses from Supabase
async function getUserExpenses(userId) {
    if (!supabase) {
        return null;
    }

    try {
        const { data, error } = await supabase
            .from('expenses')
            .select('*')
            .eq('user_id', userId)
            .order('date', { ascending: false });

        if (error) {
            console.error('Supabase error:', error);
            return null;
        }

        return data;
    } catch (error) {
        console.error('Error fetching user expenses:', error);
        return null;
    }
}

// Helper function to analyze if question is about personal data
function isPersonalDataQuestion(question) {
    const personalKeywords = [
        'my spending', 'my expenses', 'my budget', 'my money',
        'analyze my', 'my financial', 'my transactions',
        'i spend', 'i spent', 'how much did i',
        'my categories', 'my income'
    ];

    return personalKeywords.some(keyword => 
        question.toLowerCase().includes(keyword)
    );
}

// Helper function to summarize expense data
function summarizeExpenses(expenses) {
    if (!expenses || expenses.length === 0) {
        return "User has no recorded expenses yet.";
    }

    const totalAmount = expenses.reduce((sum, exp) => sum + parseFloat(exp.amount), 0);
    const categoryTotals = {};

    expenses.forEach(expense => {
        categoryTotals[expense.category] = (categoryTotals[expense.category] || 0) + parseFloat(expense.amount);
    });

    const categoryBreakdown = Object.entries(categoryTotals)
        .map(([category, amount]) => {
            const percentage = ((amount / totalAmount) * 100).toFixed(1);
            return `${category}: €${amount.toFixed(2)} (${percentage}%)`;
        })
        .join(', ');

    const recentExpenses = expenses.slice(0, 5)
        .map(exp => `€${exp.amount} on ${exp.category} (${exp.date})`)
        .join(', ');

    return `Total expenses: €${totalAmount.toFixed(2)}. Category breakdown: ${categoryBreakdown}. Recent expenses: ${recentExpenses}.`;
}

// AI Assistant endpoint
app.post('/api/ask-ai', async (req, res) => {
    try {
        const { question, userId, financialData, language } = req.body;

        if (!question) {
            return res.status(400).json({ error: 'Question is required' });
        }

        if (!groqClient) {
            return res.status(500).json({ error: 'AI service not configured. Please add GROQ_API_KEY to Secrets.' });
        }

        let promptToSend = question;
        let dataContext = '';

        // Check if this is a personal data question and we have Supabase
        if (isPersonalDataQuestion(question) && supabase && userId) {
            console.log('Personal data question detected, fetching user expenses...');
            const userExpenses = await getUserExpenses(userId);

            if (userExpenses && userExpenses.length > 0) {
                dataContext = summarizeExpenses(userExpenses);
                promptToSend = `User question: "${question}"\n\nUser's financial data: ${dataContext}\n\nPlease provide personalized advice based on their actual spending data. Respond in ${language === 'es' ? 'Spanish' : language === 'ca' ? 'Catalan' : 'English'}.`;
            } else {
                promptToSend = `User question: "${question}"\n\nNote: User has no recorded expenses yet, so provide general financial advice. Respond in ${language === 'es' ? 'Spanish' : language === 'ca' ? 'Catalan' : 'English'}.`;
            }
        } else if (financialData) {
            // Use provided financial data (for backwards compatibility)
            promptToSend = `User question: "${question}"\n\nUser's financial situation: ${financialData}\n\nRespond in ${language === 'es' ? 'Spanish' : language === 'ca' ? 'Catalan' : 'English'}.`;
        } else {
            // General question
            promptToSend = `${question}\n\nRespond in ${language === 'es' ? 'Spanish' : language === 'ca' ? 'Catalan' : 'English'}.`;
        }

        const completion = await groqClient.chat.completions.create({
            messages: [
                {
                    role: "system",
                    content: `You are a helpful financial advisor assistant for a gamified financial education app called FinanQuest. 
                    You help users learn about budgeting, saving, debt management, and financial literacy.
                    Always provide practical, educational advice suitable for young adults and students.
                    Keep responses conversational but informative. If you receive personal financial data, 
                    provide specific advice based on their actual spending patterns.
                    Respond in ${language || 'English'}.`
                },
                {
                    role: "user",
                    content: promptToSend
                }
            ],
            model: "llama-3.1-8b-instant",
            temperature: 0.7,
            max_tokens: 1000
        });

        const response = completion.choices[0]?.message?.content || "I'm sorry, I couldn't generate a response right now.";

        res.json({
            success: true,
            response: response
        });

    } catch (error) {
        console.error('AI Assistant Error:', error);

        let errorMessage = "AI service temporarily unavailable. Please try again later.";

        if (error.message && error.message.includes('rate_limit')) {
            errorMessage = "Too many requests. Please wait a moment and try again.";
        } else if (error.message && error.message.includes('quota')) {
            errorMessage = "Service quota exceeded. Please try again later.";
        }

        res.status(500).json({
            success: false,
            error: errorMessage
        });
    }
});

// Endpoint to save user expense
app.post('/api/expenses', async (req, res) => {
    try {
        const { userId, category, amount, date, description } = req.body;

        if (!supabase) {
            return res.status(500).json({ error: 'Database not configured' });
        }

        if (!userId || !category || !amount) {
            return res.status(400).json({ error: 'userId, category, and amount are required' });
        }

        const { data, error } = await supabase
            .from('expenses')
            .insert([
                {
                    user_id: userId,
                    category: category,
                    amount: parseFloat(amount),
                    date: date || new Date().toISOString().split('T')[0],
                    description: description || null
                }
            ])
            .select();

        if (error) {
            console.error('Supabase insert error:', error);
            return res.status(500).json({ error: 'Failed to save expense' });
        }

        res.json({ success: true, data: data[0] });
    } catch (error) {
        console.error('Server error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Endpoint to get user expenses
app.get('/api/expenses/:userId', async (req, res) => {
    try {
        const { userId } = req.params;

        if (!supabase) {
            return res.status(500).json({ error: 'Database not configured' });
        }

        const expenses = await getUserExpenses(userId);

        if (expenses === null) {
            return res.status(500).json({ error: 'Failed to fetch expenses' });
        }

        res.json({ success: true, data: expenses });
    } catch (error) {
        console.error('Server error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Test AI connection endpoint
app.get('/api/test-ai', async (req, res) => {
    try {
        if (!groqClient) {
            return res.status(500).json({
                success: false,
                error: 'Groq client not initialized - check GROQ_API_KEY'
            });
        }

        // Test with a simple request
        const testResponse = await groqClient.chat.completions.create({
            model: "llama3-8b-8192",
            messages: [
                {
                    role: "user",
                    content: "Say 'AI connection test successful' in exactly those words."
                }
            ],
            max_tokens: 50,
            temperature: 0.1
        });

        if (testResponse.choices && testResponse.choices[0] && testResponse.choices[0].message) {
            res.json({
                success: true,
                message: 'AI service is working correctly',
                response: testResponse.choices[0].message.content,
                model: "llama3-8b-8192"
            });
        } else {
            throw new Error('Invalid response structure');
        }
    } catch (error) {
        console.error('AI test error:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            details: {
                status: error.status,
                code: error.error?.error?.code,
                type: error.error?.error?.type
            }
        });
    }
});

// Health check endpoint
app.get('/api/health', (req, res) => {
    const status = {
        status: 'OK',
        timestamp: new Date().toISOString(),
        services: {
            groq: !!groqClient,
            supabase: !!supabase
        }
    };
    res.json(status);
});

// Keep the original endpoint for backwards compatibility
app.post('/api/ai-assistant', async (req, res) => {
    try {
        const { prompt, financialData, language } = req.body;

        if (!prompt) {
            return res.status(400).json({ error: 'Prompt is required' });
        }

        const fullPrompt = `${prompt}${financialData ? `\n\nUser's financial data: ${financialData}` : ''}\n\nRespond in ${language === 'es' ? 'Spanish' : language === 'ca' ? 'Catalan' : 'English'}.`;

        const aiResponse = await callAI(fullPrompt);
        res.json({ response: aiResponse });

    } catch (error) {
        console.error('Server error:', error);
        res.status(500).json({ error: error.message || 'Internal server error. Please try again later.' });
    }
});

// Debug endpoint for troubleshooting
app.get('/api/debug', (req, res) => {
    const debugInfo = {
        timestamp: new Date().toISOString(),
        environment: {
            nodeVersion: process.version,
            platform: process.platform
        },
        services: {
            groq: {
                initialized: !!groqClient,
                apiKeyPresent: !!process.env.GROQ_API_KEY,
                apiKeyFormat: process.env.GROQ_API_KEY ? process.env.GROQ_API_KEY.startsWith('gsk_') : false
            },
            supabase: {
                initialized: !!supabase,
                urlPresent: !!process.env.SUPABASE_URL,
                keyPresent: !!process.env.SUPABASE_SERVICE_ROLE_KEY
            }
        },
        availableEndpoints: [
            '/api/health',
            '/api/test-ai',
            '/api/ask-ai',
            '/api/expenses',
            '/api/debug'
        ]
    };

    res.json(debugInfo);
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log(`📊 Health check: http://0.0.0.0:${PORT}/api/health`);
    console.log(`🤖 AI Assistant: http://0.0.0.0:${PORT}/api/ask-ai`);
    console.log(`🔧 AI Test: http://0.0.0.0:${PORT}/api/test-ai`);
    console.log(`🐛 Debug info: http://0.0.0.0:${PORT}/api/debug`);
});