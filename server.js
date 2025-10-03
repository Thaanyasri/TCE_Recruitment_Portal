const express = require("express");
const mysql = require("mysql2");
const cors = require("cors");
const bodyParser = require("body-parser");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const PDFDocument = require("pdfkit");
const archiver = require("archiver");

const app = express();
app.use(cors());
app.use(bodyParser.json());
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

// MySQL connection
const db = mysql.createConnection({
  host: "localhost",
  user: "root",
  password: "Meena@79",
  database: "career_portal"
});

db.connect(err => {
  if (err) throw err;
  console.log("Connected to MySQL");
});

// Multer setup
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, "uploads/"),
  filename: (req, file, cb) => cb(null, Date.now() + "_" + file.originalname)
});
const upload = multer({ storage });

// Helpers
const safeValue = (val, fallback = "NIL") =>
  val && val.trim() !== "" ? val : fallback;
const safeNumber = (val, fallback = 0) =>
  val && !isNaN(val) ? Number(val) : fallback;

// 🔹 Rank recalculation
function updateRanks(callback) {
  const sql = `
    UPDATE applications a
    JOIN (
      SELECT id,
             (COALESCE(ugPercentage,0) * 0.4 + COALESCE(pgPercentage,0) * 0.6) AS score_calc,
             RANK() OVER (ORDER BY (COALESCE(ugPercentage,0) * 0.4 + COALESCE(pgPercentage,0) * 0.6) DESC) AS rnk
      FROM applications
    ) s ON a.id = s.id
    SET a.score = ROUND(s.score_calc,2), a.app_rank = s.rnk;
  `;
  db.query(sql, err => {
    if (err) console.error("Rank update error:", err);
    if (callback) callback(err);
  });
}

// 🔹 Application submission
app.post("/api/applications", upload.single("file"), (req, res) => {
  try {
    const {
      email, name, phone, department, mastersInstitute, specialization,
      phdInstitute, phdTopic, phdStatus, currentInstitution,
      jobTitle, expAcademics, expIndustry, journals, projects,
      placementIncharge, applicantType, ugPercentage, pgPercentage
    } = req.body;

    db.query("SELECT applicationId FROM applications WHERE email = ?", [email], (err, results) => {
      if (err) return res.status(500).json({ message: "Database error", error: err });

      if (results.length > 0) {
        return res.status(400).json({
          message: "Email already registered",
          applicationId: results[0].applicationId
        });
      }

      const resumeFileName = req.file ? req.file.filename : "";
      const resumeFilePath = req.file ? `/uploads/${req.file.filename}` : "";

      const sql = `
        INSERT INTO applications
        (email, name, phone, department, mastersInstitute, specialization,
        phdInstitute, phdTopic, phdStatus, currentInstitution, jobTitle,
        expAcademics, expIndustry, journals, projects, placementIncharge,
        fileName, filePath, applicantType, ugPercentage, pgPercentage)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;

      const values = [
        email || "",
        name || "",
        phone || "",
        department || "",
        safeValue(mastersInstitute),
        safeValue(specialization),
        safeValue(phdInstitute),
        safeValue(phdTopic),
        safeValue(phdStatus),
        safeValue(currentInstitution),
        safeValue(jobTitle),
        safeNumber(expAcademics),
        safeNumber(expIndustry),
        safeNumber(journals),
        safeNumber(projects),
        placementIncharge === "Yes" ? "Yes" : "No",
        resumeFileName,
        resumeFilePath,
        applicantType || "Fresher",
        safeNumber(ugPercentage),
        safeNumber(pgPercentage)
      ];

      db.query(sql, values, (err, result) => {
        if (err) return res.status(500).json({ message: "Database error", error: err });

        const insertId = result.insertId;
        const applicationId = `TCE${new Date().getFullYear()}${String(insertId).padStart(4, "0")}`;

        db.query("UPDATE applications SET applicationId = ? WHERE id = ?", [applicationId, insertId]);

        const pdfFileName = `application_${Date.now()}.pdf`;
        const pdfPath = path.join(__dirname, "uploads", pdfFileName);
        const applicationPdfPath = `/uploads/${pdfFileName}`;
        const doc = new PDFDocument();
        const writeStream = fs.createWriteStream(pdfPath);
        doc.pipe(writeStream);

        doc.fontSize(20).text("Thiagarajar College of Engineering", { align: "center" });
        doc.moveDown().fontSize(16).text("Application Form", { align: "center" });
        doc.moveDown();

        doc.fontSize(12)
          .text(`Application ID: ${applicationId}`)
          .text(`Name: ${name}`)
          .text(`Email: ${email}`)
          .text(`Phone: ${phone}`)
          .text(`Department: ${department}`)
          .text(`UG %: ${ugPercentage}`)
          .text(`PG %: ${pgPercentage}`);

        doc.end();

        writeStream.on("finish", () => {
          db.query("UPDATE applications SET applicationPdfPath = ? WHERE id = ?", [applicationPdfPath, insertId]);

          // ✅ Update ranks after inserting
          updateRanks();

          res.json({
            message: "Application submitted successfully",
            applicationId,
            pdfUrl: applicationPdfPath,
            resumeUrl: resumeFilePath
          });
        });
      });
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error });
  }
});

// 🔹 Get distinct years
app.get("/api/applications/years", (req, res) => {
  const sql = "SELECT DISTINCT YEAR(created_at) as year FROM applications ORDER BY year ASC";
  db.query(sql, (err, results) => {
    if (err) return res.status(500).json({ message: "Database error" });
    res.json({ years: results.map(r => r.year) });
  });
});

// 🔹 Get filtered + paginated applications (extended with rank filters)
app.get("/api/applications", (req, res) => {
  let {
    year, month, search, department, specialization, phdStatus,
    placementIncharge, applicantType, ugMin, ugMax, pgMin, pgMax,
    scoreMin, scoreMax, rankMin, rankMax, page = 1, pageSize = 10
  } = req.query;

  page = parseInt(page);
  pageSize = parseInt(pageSize);

  let conditions = [];
  let values = [];

  if (year) { conditions.push("YEAR(created_at) = ?"); values.push(year); }
  if (month) { conditions.push("MONTH(created_at) = ?"); values.push(month); }
  if (search) { conditions.push("(name LIKE ? OR email LIKE ?)"); values.push(`%${search}%`, `%${search}%`); }
  if (department) { conditions.push("department = ?"); values.push(department); }
  if (specialization) { conditions.push("specialization = ?"); values.push(specialization); }
  if (phdStatus) { conditions.push("phdStatus = ?"); values.push(phdStatus); }
  if (placementIncharge) { conditions.push("placementIncharge = ?"); values.push(placementIncharge); }
  if (applicantType) { conditions.push("applicantType = ?"); values.push(applicantType); }
  if (ugMin) { conditions.push("ugPercentage >= ?"); values.push(ugMin); }
  if (ugMax) { conditions.push("ugPercentage <= ?"); values.push(ugMax); }
  if (pgMin) { conditions.push("pgPercentage >= ?"); values.push(pgMin); }
  if (pgMax) { conditions.push("pgPercentage <= ?"); values.push(pgMax); }
  if (scoreMin) { conditions.push("score >= ?"); values.push(scoreMin); }
  if (scoreMax) { conditions.push("score <= ?"); values.push(scoreMax); }
  if (rankMin) { conditions.push("app_rank >= ?"); values.push(rankMin); }
  if (rankMax) { conditions.push("app_rank <= ?"); values.push(rankMax); }

  const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
  const sqlCount = `SELECT COUNT(*) as count FROM applications ${where}`;
  const sqlData = `SELECT * FROM applications ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`;

  db.query(sqlCount, values, (err, countResult) => {
    if (err) return res.status(500).json({ message: "Database error" });
    const total = countResult[0].count;
    const offset = (page - 1) * pageSize;
    db.query(sqlData, [...values, pageSize, offset], (err, rows) => {
      if (err) return res.status(500).json({ message: "Database error" });
      res.json({ total, rows });
    });
  });
});

// 🔹 Download single PDF by ID
app.get("/api/applications/:id/pdf", (req, res) => {
  const { id } = req.params;
  db.query("SELECT applicationPdfPath FROM applications WHERE id = ?", [id], (err, results) => {
    if (err || results.length === 0) return res.status(404).json({ message: "PDF not found" });
    const pdfPath = path.join(__dirname, results[0].applicationPdfPath);
    res.download(pdfPath);
  });
});

// 🔹 Export PDFs ZIP
app.get("/api/applications/export", (req, res) => {
  let { year, month, search, department, specialization, phdStatus, placementIncharge } = req.query;

  let conditions = [];
  let values = [];

  if (year) { conditions.push("YEAR(created_at) = ?"); values.push(year); }
  if (month) { conditions.push("MONTH(created_at) = ?"); values.push(month); }
  if (search) { conditions.push("(name LIKE ? OR email LIKE ?)"); values.push(`%${search}%`, `%${search}%`); }
  if (department) { conditions.push("department = ?"); values.push(department); }
  if (specialization) { conditions.push("specialization = ?"); values.push(specialization); }
  if (phdStatus) { conditions.push("phdStatus = ?"); values.push(phdStatus); }
  if (placementIncharge) { conditions.push("placementIncharge = ?"); values.push(placementIncharge); }

  const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
  const sql = `SELECT applicationPdfPath, applicationId FROM applications ${where}`;
  db.query(sql, values, (err, rows) => {
    if (err) return res.status(500).json({ message: "Database error" });

    res.attachment(`applications_export_${Date.now()}.zip`);
    const archive = archiver("zip", { zlib: { level: 9 } });
    archive.pipe(res);

    rows.forEach(row => {
      if (row.applicationPdfPath) {
        const filePath = path.join(__dirname, row.applicationPdfPath);
        if (fs.existsSync(filePath)) {
          archive.file(filePath, { name: `${row.applicationId}.pdf` });
        }
      }
    });

    archive.finalize();
  });
});

app.listen(5007, () => console.log("Backend running on http://localhost:5007"));
