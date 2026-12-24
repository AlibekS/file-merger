// Заглушка Microsoft Word для проверки моста «приложение → PowerShell → COM» на Windows без Office.
// Внепроцессный COM-сервер (WINWORD.EXE) с ProgID Word.Application: сигнатуры методов повторяют
// библиотеку типов Word — необязательные параметры VARIANT*, до 17 аргументов.
// Вместо конвертации пишет журнал полученных аргументов и копирует готовый образец результата.
//
// Как и предполагается для настоящего Word, Open не принимает пустые значения (VT_EMPTY) на месте
// неуказанных параметров и отвечает E_POINTER. Имя файла с «fail» — Open всегда возвращает ошибку,
// с «locked» — сообщение о неверном пароле, с «hang» — зависает. Файл version.txt рядом — номер версии.

using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

[assembly: ComVisible(false)]
[assembly: Guid("6f0c5a0e-5b0e-4a53-9f0e-0a4c1f5d0001")]
[assembly: AssemblyVersion("1.0.0.0")]

namespace FakeWord
{
    [ComVisible(true), Guid("6f0c5a0e-5b0e-4a53-9f0e-0a4c1f5d0010"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    public interface IWordApplication
    {
        IWordDocuments Documents { get; }
        bool Visible { get; set; }
        int DisplayAlerts { get; set; }
        int AutomationSecurity { get; set; }
        string Caption { get; set; }
        string Version { get; }
        void Quit([In, Optional] ref object SaveChanges, [In, Optional] ref object OriginalFormat, [In, Optional] ref object RouteDocument);
    }

    [ComVisible(true), Guid("6f0c5a0e-5b0e-4a53-9f0e-0a4c1f5d0011"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    public interface IWordDocuments
    {
        int Count { get; }
        IWordDocument Open(
            [In] ref object FileName, [In, Optional] ref object ConfirmConversions, [In, Optional] ref object ReadOnly,
            [In, Optional] ref object AddToRecentFiles, [In, Optional] ref object PasswordDocument,
            [In, Optional] ref object PasswordTemplate, [In, Optional] ref object Revert,
            [In, Optional] ref object WritePasswordDocument, [In, Optional] ref object WritePasswordTemplate,
            [In, Optional] ref object Format, [In, Optional] ref object Encoding, [In, Optional] ref object Visible,
            [In, Optional] ref object OpenAndRepair, [In, Optional] ref object DocumentDirection,
            [In, Optional] ref object NoEncodingDialog, [In, Optional] ref object XMLTransform);
    }

    [ComVisible(true), Guid("6f0c5a0e-5b0e-4a53-9f0e-0a4c1f5d0012"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    public interface IWordDocument
    {
        string FullName { get; }
        void Close([In, Optional] ref object SaveChanges, [In, Optional] ref object OriginalFormat, [In, Optional] ref object RouteDocument);
        void ExportAsFixedFormat(
            [In] string OutputFileName, [In] int ExportFormat, [In, Optional, DefaultParameterValue(false)] bool OpenAfterExport,
            [In, Optional, DefaultParameterValue(0)] int OptimizeFor, [In, Optional, DefaultParameterValue(0)] int Range,
            [In, Optional, DefaultParameterValue(1)] int From, [In, Optional, DefaultParameterValue(1)] int To,
            [In, Optional, DefaultParameterValue(0)] int Item, [In, Optional, DefaultParameterValue(false)] bool IncludeDocProps,
            [In, Optional, DefaultParameterValue(true)] bool KeepIRM, [In, Optional, DefaultParameterValue(0)] int CreateBookmarks,
            [In, Optional, DefaultParameterValue(true)] bool DocStructureTags, [In, Optional, DefaultParameterValue(true)] bool BitmapMissingFonts,
            [In, Optional, DefaultParameterValue(false)] bool UseISO19005_1, [In, Optional] ref object FixedFormatExtClassPtr);
        void SaveAs2(
            [In, Optional] ref object FileName, [In, Optional] ref object FileFormat, [In, Optional] ref object LockComments,
            [In, Optional] ref object Password, [In, Optional] ref object AddToRecentFiles, [In, Optional] ref object WritePassword,
            [In, Optional] ref object ReadOnlyRecommended, [In, Optional] ref object EmbedTrueTypeFonts,
            [In, Optional] ref object SaveNativePictureFormat, [In, Optional] ref object SaveFormsData,
            [In, Optional] ref object SaveAsAOCELetter, [In, Optional] ref object Encoding, [In, Optional] ref object InsertLineBreaks,
            [In, Optional] ref object AllowSubstitutions, [In, Optional] ref object LineEnding, [In, Optional] ref object AddBiDiMarks,
            [In, Optional] ref object CompatibilityMode);
    }

    static class Log
    {
        static readonly string Dir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        public static string Sample(string ext) { return Path.Combine(Dir, "sample." + ext); }
        public static string Show(object o)
        {
            if (o == null) return "<empty>";
            if (o is Missing) return "<missing>";
            return o.GetType().Name + ":" + o;
        }
        public static void Write(string method, params object[] args)
        {
            StringBuilder sb = new StringBuilder(method + "(");
            for (int i = 0; i < args.Length; i++) sb.Append(i > 0 ? ", " : "").Append(Show(args[i]));
            File.AppendAllText(Path.Combine(Dir, "calls.log"), sb.Append(")\r\n").ToString(), new UTF8Encoding(false));
        }
    }

    [ComVisible(true), Guid("6f0c5a0e-5b0e-4a53-9f0e-0a4c1f5d0002"), ProgId("Word.Application"), ClassInterface(ClassInterfaceType.None)]
    public class WordApplication : StandardOleMarshalObject, IWordApplication
    {
        readonly WordDocuments docs = new WordDocuments();
        string caption = "Word";
        public IWordDocuments Documents { get { return docs; } }
        public bool Visible { get; set; }
        public int DisplayAlerts { get; set; }
        public int AutomationSecurity { get; set; }
        public string Caption { get { return caption; } set { caption = value; } }
        public string Version
        {
            get
            {
                string f = Path.Combine(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location), "version.txt");
                return File.Exists(f) ? File.ReadAllText(f).Trim() : "16.0";
            }
        }
        public void Quit(ref object a, ref object b, ref object c)
        {
            Log.Write("Quit", a);
            Timer t = new Timer();
            t.Interval = 200;
            t.Tick += delegate { Application.ExitThread(); };
            t.Start();
        }
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public class WordDocuments : StandardOleMarshalObject, IWordDocuments
    {
        public int Count { get { return 0; } }
        public IWordDocument Open(ref object p1, ref object p2, ref object p3, ref object p4, ref object p5, ref object p6, ref object p7,
            ref object p8, ref object p9, ref object p10, ref object p11, ref object p12, ref object p13, ref object p14, ref object p15, ref object p16)
        {
            Log.Write("Open", p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11, p12, p13, p14, p15, p16);
            string file = p1 as string;
            if (file == null || !File.Exists(file)) throw new COMException("Файл не найден: " + Log.Show(p1), unchecked((int)0x800A1436));
            foreach (object p in new object[] { p2, p3, p4, p5, p6, p7, p8, p9, p10, p11, p12, p13, p14, p15, p16 })
                if (p == null) throw new COMException("", unchecked((int)0x80004003));
            // Скрытое модальное окно: Word не отвечает, пока его не завершат.
            if (Path.GetFileName(file).Contains("hang")) System.Threading.Thread.Sleep(System.Threading.Timeout.Infinite);
            if (Path.GetFileName(file).Contains("locked")) throw new COMException("Неверный пароль.", unchecked((int)0x800A1520));
            // E_POINTER — .NET превращает его в «Ссылка на объект не указывает на экземпляр объекта».
            if (Path.GetFileName(file).Contains("fail")) throw new COMException("", unchecked((int)0x80004003));
            if (Path.GetFileName(file).Contains("broken")) throw new COMException("Файл поврежден.", unchecked((int)0x800A1759));
            return new WordDocument(file);
        }
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public class WordDocument : StandardOleMarshalObject, IWordDocument
    {
        readonly string file;
        public WordDocument(string f) { file = f; }
        public string FullName { get { return file; } }
        public void Close(ref object a, ref object b, ref object c) { Log.Write("Close", a); }
        public void ExportAsFixedFormat(string p1, int p2, bool p3, int p4, int p5, int p6, int p7, int p8, bool p9, bool p10, int p11, bool p12, bool p13, bool p14, ref object p15)
        {
            Log.Write("ExportAsFixedFormat", p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11, p12, p13, p14, p15);
            File.Copy(Log.Sample("pdf"), p1, true);
        }
        public void SaveAs2(ref object p1, ref object p2, ref object p3, ref object p4, ref object p5, ref object p6, ref object p7, ref object p8,
            ref object p9, ref object p10, ref object p11, ref object p12, ref object p13, ref object p14, ref object p15, ref object p16, ref object p17)
        {
            Log.Write("SaveAs2", p1, p2, p3, p4, p5);
            File.Copy(Log.Sample("docx"), (string)p1, true);
        }
    }

    static class Program
    {
        [STAThread]
        static void Main()
        {
            RegistrationServices rs = new RegistrationServices();
            int cookie = rs.RegisterTypeForComClients(typeof(WordApplication), RegistrationClassContext.LocalServer, RegistrationConnectionType.MultipleUse);
            Application.Run();
            rs.UnregisterTypeForComClients(cookie);
        }
    }
}
