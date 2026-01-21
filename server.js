import express from "express";
import cors from "cors";
import multer from "multer";
import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import pdfParse from "pdf-parse";
import mammoth from "mammoth";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const upload = multer({ storage: multer.memoryStorage() });

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function cleanText(t = "") {
  return t.replace(/\s+/g, " ").trim();
}

async function extractTextFromFile(file) {
  const name = file.originalname.toLowerCase();

  if (name.endsWith(".pdf")) {
    const data = await pdfParse(file.buffer);
    return cleanText(data.text);
  }

  if (name.endsWith(".docx")) {
    const result = await mammoth.extractRawText({ buffer: file.buffer });
    return cleanText(result.value);
  }

  return "";
}

async function geminiExtract(resumeText) {
  const fallback = {
    name: null,
    email: null,
    phone: null,
    years_experience: null,
    role: null,
    skills: []
  };

  try {
    const prompt = `
Extract structured information from this resume text.
Return JSON ONLY in this exact format:

{
  "name": "string or null",
  "email": "string or null",
  "phone": "string or null",
  "years_experience": number or null,
  "role": "string or null",
  "skills": ["skill1","skill2"]
}

Resume Text:
${resumeText.slice(0, 12000)}
`;

    const resp = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=" +
        process.env.GEMINI_API_KEY,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }]
        })
      }
    );

    const json = await resp.json();
    const text = json?.candidates?.[0]?.content?.parts?.[0]?.text || "";

    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return fallback;

    const parsed = JSON.parse(match[0]);
    return {
      ...fallback,
      ...parsed,
      years_experience: parsed?.years_experience ?? null,
      skills: Array.isArray(parsed?.skills) ? parsed.skills : []
    };
  } catch (e) {
    return fallback;
  }
}

app.post("/upload", upload.array("resumes"), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) {
      return res.status(400).json({ ok: false, message: "No files uploaded" });
    }

    const inserted = [];

    for (const file of files) {
      const filePath = `uploads/${Date.now()}-${file.originalname}`;

      const { error: upErr } = await supabase.storage
        .from("resumes")
        .upload(filePath, file.buffer, {
          contentType: file.mimetype,
          upsert: false
        });

      if (upErr) continue;

      const { data: publicUrlData } = supabase.storage
        .from("resumes")
        .getPublicUrl(filePath);

      const resume_file_url = publicUrlData?.publicUrl || null;

      const resume_text = await extractTextFromFile(file);
      const info = await geminiExtract(resume_text);

      const { data, error } = await supabase
        .from("candidates")
        .insert([
          {
            name: info.name,
            email: info.email,
            phone: info.phone,
            years_experience: info.years_experience,
            detected_role: info.role,
            skills: info.skills,
            resume_file_url,
            resume_text
          }
        ])
        .select()
        .single();

      if (!error && data) inserted.push(data);
    }

    return res.json({
      ok: true,
      message: "Uploaded and processed resumes",
      insertedCount: inserted.length,
      candidates: inserted
    });
  } catch (err) {
    res.status(500).json({ ok: false, message: "Server error" });
  }
});

app.post("/filter", async (req, res) => {
  try {
    const { role, exp, additional } = req.body;

    const { data, error } = await supabase.from("candidates").select("*");
    if (error) return res.status(500).json({ ok: false, message: "DB error" });

    const roleQuery = (role || "").toLowerCase().trim();
    const addQuery = (additional || "").toLowerCase().trim();
    const expNum = Number(exp || 0);

    const additionalWords = addQuery
      ? addQuery.split(",").map((w) => w.trim()).filter(Boolean)
      : [];

    const eligible = (data || []).filter((c) => {
      const text = (c.resume_text || "").toLowerCase();
      const cRole = (c.detected_role || "").toLowerCase();
      const years = Number(c.years_experience || 0);

      if (expNum > 0 && years < expNum) return false;

      if (roleQuery) {
        const roleOk =
          text.includes(roleQuery) || cRole.includes(roleQuery);
        if (!roleOk) return false;
      }

      if (additionalWords.length) {
        const allMatch = additionalWords.every((w) => text.includes(w));
        if (!allMatch) return false;
      }

      return true;
    });

    res.json({ ok: true, eligible });
  } catch (err) {
    res.status(500).json({ ok: false, message: "Server error" });
  }
});

app.get("/", (req, res) => res.send("Resume Filter API Running ✅"));

app.listen(process.env.PORT || 5000, () => {
  console.log("Server running on port", process.env.PORT || 5000);
});
