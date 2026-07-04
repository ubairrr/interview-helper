import React, { useState, useEffect } from 'react';

const FIELDS = [
    { key: 'deepgramApiKey', label: 'Deepgram API Key', placeholder: 'dg_...' },
    { key: 'llmApiKey', label: 'LLM API Key', placeholder: 'AIzaSy... (Gemini) or nvapi-... (NVIDIA)' },
    { key: 'llmApiUrl', label: 'LLM API URL', placeholder: 'https://generativelanguage.googleapis.com/v1beta/ or https://integrate.api.nvidia.com/v1' },
    { key: 'llmModel', label: 'LLM Model', placeholder: 'gemini-2.5-flash or meta/llama-3.2-90b-vision-instruct' },
    { key: 'llmVisionModel', label: 'LLM Vision Model (Optional)', placeholder: 'gemini-1.5-pro (falls back to LLM Model)' },
];

export default function SettingsPanel({ onClose }) {
    const [settings, setSettings] = useState({});
    const [saved, setSaved] = useState(false);
    const [docs, setDocs] = useState({ hasResume: false, resumeFileName: '', resumeWordCount: 0, hasJD: false });
    const [uploadStatus, setUploadStatus] = useState({ resume: null, jd: null });


    useEffect(() => {
        window.electron.getSettings().then(setSettings);
        window.electron.getDocuments().then(setDocs);

        window.electron.on('upload-progress', ({ status, type }) => {
            const key = type === 'resume' ? 'resume' : 'jd';
            setUploadStatus(prev => ({ ...prev, [key]: status }));
            if (status === 'done') {
                window.electron.getDocuments().then(setDocs);
            }
        });

        return () => window.electron.removeAllListeners('upload-progress');
    }, []);

    const handleChange = (key, value) => {
        setSettings(prev => ({ ...prev, [key]: value }));
    };

    const handleSave = async () => {
        for (const [key, value] of Object.entries(settings)) {
            await window.electron.setSetting(key, value);
        }
        setSaved(true);
        setTimeout(() => setSaved(false), 2000);
    };

    const handleUpload = async (type) => {
        const key = type === 'resume' ? 'resume' : 'jd';
        setUploadStatus(prev => ({ ...prev, [key]: 'parsing' }));
        const result = await window.electron.uploadDocument(type);
        if (!result) {
            // User cancelled
            setUploadStatus(prev => ({ ...prev, [key]: null }));
        } else if (result.error) {
            setUploadStatus(prev => ({ ...prev, [key]: `error:${result.error}` }));
        }
        // On success, progress events handle the status update
    };

    const handleClear = async (type) => {
        await window.electron.clearDocument(type);
        const key = type === 'resume' ? 'resume' : 'jd';
        setUploadStatus(prev => ({ ...prev, [key]: null }));
        window.electron.getDocuments().then(setDocs);
    };

    return (
        <div style={{
            position: 'absolute', inset: 0,
            background: 'rgba(10,10,20,0.92)',
            backdropFilter: 'blur(8px)',
            display: 'flex', flexDirection: 'column',
            padding: '16px', gap: '10px', zIndex: 100,
            overflowY: 'auto',
        }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ color: 'white', fontSize: 13, fontWeight: 600 }}>⚙ Settings</span>
                <button onClick={onClose} style={btnStyle('#ffffff20', '#ffffff')}>✕</button>
            </div>

            {FIELDS.map(({ key, label, placeholder }) => (
                <label key={key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ color: 'rgba(255,255,255,0.5)', fontSize: 10 }}>{label}</span>
                    <input
                        type={key.toLowerCase().includes('key') ? 'password' : 'text'}
                        value={settings[key] || ''}
                        placeholder={placeholder}
                        onChange={e => handleChange(key, e.target.value)}
                        style={inputStyle}
                    />
                </label>
            ))}

            {/* Context Documents */}
            <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 8 }}>
                <span style={{ color: 'rgba(255,255,255,0.4)', fontSize: 9, textTransform: 'uppercase', letterSpacing: '0.8px' }}>
                    Context Documents
                </span>
                <DocumentCard
                    label="Resume"
                    note="Saved permanently"
                    hasDoc={docs.hasResume}
                    fileName={docs.resumeFileName}
                    wordCount={docs.resumeWordCount}
                    status={uploadStatus.resume}
                    onUpload={() => handleUpload('resume')}
                    onClear={() => handleClear('resume')}
                />
                <DocumentCard
                    label="Job Description"
                    note="This session only"
                    hasDoc={docs.hasJD}
                    status={uploadStatus.jd}
                    onUpload={() => handleUpload('jd')}
                    onClear={() => handleClear('jd')}
                />
            </div>

            <button
                onClick={handleSave}
                style={btnStyle(saved ? '#22c55e40' : '#6366f140', saved ? '#22c55e' : '#818cf8')}
            >
                {saved ? '✓ Saved!' : 'Save Settings'}
            </button>
        </div>
    );
}

function DocumentCard({ label, note, hasDoc, fileName, wordCount, status, onUpload, onClear }) {
    const isLoading = status === 'parsing' || status === 'summarizing';
    const isError = status && status.startsWith('error:');
    const loadingLabel = status === 'summarizing' ? '⏳ Summarizing...' : '⏳ Parsing file...';

    const statusText = isLoading
        ? loadingLabel
        : isError
            ? `⚠ ${status.replace('error:', '')}`
            : hasDoc
                ? `✓ ${fileName}${wordCount ? ` · ${wordCount.toLocaleString()} words` : ''}`
                : 'Not uploaded';

    const statusColor = isError ? '#f87171' : hasDoc && !isLoading ? '#4ade80' : 'rgba(255,255,255,0.3)';

    return (
        <div style={{
            background: 'rgba(255,255,255,0.04)',
            border: '1px solid rgba(255,255,255,0.08)',
            borderRadius: 4,
            padding: '8px 10px',
            marginTop: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
        }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ color: 'rgba(255,255,255,0.7)', fontSize: 11, fontWeight: 600 }}>{label}</span>
                <span style={{ fontSize: 9, color: 'rgba(255,255,255,0.25)', fontStyle: 'italic' }}>{note}</span>
            </div>

            <div style={{ fontSize: 10, color: statusColor }}>{statusText}</div>

            <div style={{ display: 'flex', gap: 6 }}>
                <button
                    onClick={onUpload}
                    disabled={isLoading}
                    style={{
                        ...btnStyle('rgba(99,102,241,0.2)', '#818cf8'),
                        opacity: isLoading ? 0.5 : 1,
                        cursor: isLoading ? 'wait' : 'pointer',
                        fontSize: 10,
                        padding: '4px 8px',
                    }}
                >
                    {isLoading ? 'Processing...' : `Upload ${label}`}
                </button>
                {hasDoc && !isLoading && (
                    <button
                        onClick={onClear}
                        style={{
                            ...btnStyle('rgba(255,60,60,0.1)', 'rgba(248,113,113,0.7)'),
                            fontSize: 10,
                            padding: '4px 8px',
                        }}
                    >
                        Clear
                    </button>
                )}
            </div>
        </div>
    );
}

const inputStyle = {
    background: 'rgba(255,255,255,0.08)',
    border: '1px solid rgba(255,255,255,0.15)',
    borderRadius: 4, padding: '5px 8px',
    color: 'white', fontSize: 12, outline: 'none',
    fontFamily: 'monospace',
};

function btnStyle(bg, color) {
    return {
        background: bg, border: `1px solid ${color}40`,
        borderRadius: 4, padding: '6px 12px',
        color, fontSize: 11, cursor: 'pointer',
    };
}
