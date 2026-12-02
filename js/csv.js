// ================================================================
//  CSV EXPORT / IMPORT
// ================================================================
function exportCSV() {
    const activities = getActivities();
    const rows = [];
    for (const day of activities) {
        for (const p of day.periods) {
            rows.push([
                day.date,
                p.periodNumber,
                p.classSection || '',
                p.classwork || '',
                p.homework || '',
                p.photoUrl || ''
            ]);
        }
    }
    if (rows.length === 0) {
        showToast('No data to export.', 'warning');
        return;
    }
    const header = ['date', 'period_number', 'class_section', 'classwork', 'homework', 'photo_url'];
    const csvContent = [header.join(','), ...rows.map(r => r.map(v => `"${v}"`).join(','))].join('\n');
    const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'activities.csv';
    link.click();
    URL.revokeObjectURL(link.href);
    showToast('Exported entries.', 'success');
}

function importCSV(file) {
    const reader = new FileReader();
    reader.onload = function (e) {
        try {
            const text = e.target.result;
            const lines = text.split('\n').filter(l => l.trim());
            if (lines.length < 2) { showToast('CSV must have a header row and at least one data row.', 'error'); return; }
            const header = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, '').toLowerCase());
            const dateIdx = header.indexOf('date');
            const periodIdx = header.indexOf('period_number');
            const classIdx = header.indexOf('class_section');
            const workIdx = header.indexOf('classwork');
            const homeIdx = header.indexOf('homework');
            const photoIdx = header.indexOf('photo_url');
            if (dateIdx < 0 || periodIdx < 0) { showToast('CSV must have "date" and "period_number" columns.', 'error'); return; }
            const grouped = {};
            for (let i = 1; i < lines.length; i++) {
                const cols = parseCSVLine(lines[i]);
                if (cols.length < 2) continue;
                const date = cols[dateIdx]?.trim() || '';
                const period = parseInt(cols[periodIdx]?.trim()) || 0;
                if (!date || !period) continue;
                if (!grouped[date]) grouped[date] = [];
                grouped[date].push({ periodNumber: period, classSection: classIdx >= 0 ? (cols[classIdx]?.trim() || '') : '', subjectTopics: '', classwork: workIdx >= 0 ? (cols[workIdx]?.trim() || '') : '', homework: homeIdx >= 0 ? (cols[homeIdx]?.trim() || '') : '', photoUrl: photoIdx >= 0 ? (cols[photoIdx]?.trim() || '') : '' });
            }
            const activities = Object.keys(grouped).map(date => ({ id: generateId(), date: date, periods: grouped[date].sort((a, b) => a.periodNumber - b.periodNumber) }));
            if (activities.length === 0) { showToast('No valid data found in CSV.', 'warning'); return; }
            const existing = getActivities();
            const newActivities = [...existing];
            for (const act of activities) { const idx = newActivities.findIndex(a => a.date === act.date); if (idx >= 0) newActivities[idx] = act; else newActivities.push(act); }
            saveActivities(newActivities);
            showToast('Imported days from CSV.', 'success');
            renderViewTab();
            updateBadge();
        } catch (err) { showToast('Error parsing CSV: ' + err.message, 'error'); }
    };
    reader.readAsText(file, 'UTF-8');
}

function parseCSVLine(line) {
    const result = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuotes) {
            if (ch === '"' && (i + 1 < line.length && line[i + 1] === '"')) { current += '"'; i++; }
            else if (ch === '"') { inQuotes = false; }
            else { current += ch; }
        } else {
            if (ch === '"') { inQuotes = true; }
            else if (ch === ',') { result.push(current.trim()); current = ''; }
            else { current += ch; }
        }
    }
    result.push(current.trim());
    return result;
}

// ================================================================
//  STUDENT DATA RETRIEVAL (Supabase-First, Consistent with Ledger)
// ================================================================
window.studentsDB = [];
window.studentsDBReady = false;

const DIARY_STUDENTS_CACHE_KEY = 'teacherDiary.students';

function mapLedgerStudentRow(s) {
    return {
        id: s.id || '',
        admissionNumber: s.admission_number || s.admissionNumber || '',
        name: s.name || '',
        class: s.class || '',
        section: s.section || '',
        rollNo: s.roll_number || s.rollNo || '',
        fatherName: s.father_name || s.fatherName || '',
        phone: s.phone || '',
        status: s.status || 'active'
    };
}

async function loadStudentsFromSupabase() {
    const isOffline = localStorage.getItem('offlineMode') === 'true';
    const client = (typeof window.getSupabaseClient === 'function')
        ? window.getSupabaseClient()
        : (window.App && window.App.supabase ? window.App.supabase : null);

    if (!isOffline && client) {
        try {
            const { data: { session } } = await client.auth.getSession();
            if (!session) {
                throw new Error('Authentication session not active');
            }

            const { data, error } = await client
                .from('students')
                .select('id, school_id, admission_number, name, roll_number, class, section, father_name, phone, status')
                .order('name', { ascending: true });

            if (error) throw error;

            const db = (data || [])
                .filter(s => (s.status || 'active') !== 'inactive')
                .map(mapLedgerStudentRow);

            window.studentsDB = db;
            window.studentsDBReady = true;
            try {
                localStorage.setItem(DIARY_STUDENTS_CACHE_KEY, JSON.stringify(db));
            } catch (e) {}
            console.log(`Loaded ${db.length} active students from Supabase.`);
            return db;
        } catch (err) {
            console.warn('Failed to fetch students from Supabase, checking local cache:', err.message || err);
            try {
                const cachedRaw = localStorage.getItem(DIARY_STUDENTS_CACHE_KEY);
                if (cachedRaw) {
                    const cached = JSON.parse(cachedRaw);
                    if (Array.isArray(cached)) {
                        window.studentsDB = cached;
                        window.studentsDBReady = true;
                        return cached;
                    }
                }
            } catch (e) {}
            window.studentsDB = [];
            window.studentsDBReady = true;
            return [];
        }
    }

    // Explicit offline / demo mode fallback: cached students or sample CSV
    try {
        const cachedRaw = localStorage.getItem(DIARY_STUDENTS_CACHE_KEY);
        if (cachedRaw) {
            const cached = JSON.parse(cachedRaw);
            if (Array.isArray(cached) && cached.length > 0) {
                window.studentsDB = cached;
                window.studentsDBReady = true;
                return cached;
            }
        }
    } catch (e) {}

    try {
        const response = await fetch('data/test_students.csv');
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        const lines = text.split('\n').filter(l => l.trim());
        if (lines.length < 2) {
            window.studentsDB = [];
            window.studentsDBReady = true;
            return [];
        }

        const header = lines[0].split(',').map(h => h.trim().toLowerCase());
        const admIdx = header.indexOf('admission_no') !== -1 ? header.indexOf('admission_no') : header.indexOf('student_id');
        const nameIdx = header.indexOf('student_name');
        const classIdx = header.indexOf('class');
        const secIdx = header.indexOf('section');
        const rollIdx = header.indexOf('roll_number') !== -1 ? header.indexOf('roll_number') : header.indexOf('roll_no');

        const db = [];
        for (let i = 1; i < lines.length; i++) {
            const cols = parseCSVLine(lines[i]);
            if (cols.length < 2) continue;
            db.push({
                id: cols[admIdx] || '',
                admissionNumber: cols[admIdx] || '',
                name: cols[nameIdx] || '',
                class: cols[classIdx] || '',
                section: cols[secIdx] || '',
                rollNo: cols[rollIdx] || '',
                status: 'active'
            });
        }
        window.studentsDB = db;
        window.studentsDBReady = true;
        console.log(`Loaded ${db.length} students from offline CSV fallback.`);
        return db;
    } catch (e) {
        console.error('Failed to load offline students CSV:', e);
        window.studentsDB = [];
        window.studentsDBReady = false;
        return [];
    }
}

window.loadStudentsFromSupabase = loadStudentsFromSupabase;
window.loadTestStudents = loadStudentsFromSupabase;
